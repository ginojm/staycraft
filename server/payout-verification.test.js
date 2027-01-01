import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

test('payout verification: isolated bank circuit, immutable success, races, failures, webhooks and accounting', {skip:!process.env.TEST_DATABASE_URL}, async()=>{
  const admin=new pg.Client({connectionString:process.env.TEST_DATABASE_URL})
  const database=`staycraft_payout_${randomUUID().replaceAll('-','')}`
  await admin.connect()
  let db,api,stop
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const url=new URL(process.env.TEST_DATABASE_URL);url.pathname=`/${database}`
    const approver=randomUUID()
    const adminApprover=randomUUID()
    const env={...process.env,DATABASE_URL:url.href,APP_ENV:'staging',STRIPE_MODE:'test',ENABLE_STRIPE_PAYMENTS:'true',ENABLE_PAYOUTS:'false',ENABLE_PAYOUT_TEST:'true',PAYOUT_TEST_OWN_FUNDS_APPROVED:'true',PAYOUT_TEST_BUDGET_CENTS:'100000',PAYOUT_TEST_MAX_FEE_CENTS:'0',PAYOUT_TEST_APPROVER_IDS:`${approver},${adminApprover}`,STRIPE_SECRET_KEY:'sk_test_mock_only',STRIPE_PUBLISHABLE_KEY:'pk_test_mock_only',STRIPE_WEBHOOK_SECRET:'whsec_mock_only',ENABLE_CALENDAR_SYNC:'false',ENABLE_SCHEDULED_MESSAGES:'false',JWT_SECRET:'payout_isolated_secret_not_for_real_use_123456789',NODE_ENV:'test',STAYCRAFT_TEST_NO_LISTEN:'1'}
    const migrate=spawnSync(process.execPath,['server/migrate.js'],{env,encoding:'utf8'});assert.equal(migrate.status,0,migrate.stderr)
    Object.assign(process.env,env)
    db=(await import('./db.js')).pool
    const {createPayoutVerificationService}=await import('./payout-verification.js')
    const {payoutVerificationConfig,verificationExecutionAllowed}=await import('./payout-verification-config.js')
    const {stripeVerificationProvider}=await import('./payout-verification-provider.js')
    assert.equal(payoutVerificationConfig({}).enabled,false)
    const config={environment:'staging',stripeMode:'test',enabled:true,paymentsEnabled:true,ownFundsApproved:true,budgetCents:10000,maxFeeCents:0,approvers:[approver,adminApprover]}
    for(const field of ['enabled','paymentsEnabled','ownFundsApproved'])assert.equal(verificationExecutionAllowed({...config,[field]:false}),false)
    assert.equal(verificationExecutionAllowed({...config,payoutsEnabled:false}),true)
    assert.equal(verificationExecutionAllowed({...config,approvers:[]}),false)
    assert.equal(verificationExecutionAllowed({...config,environment:'production'}),false)
    assert.equal(verificationExecutionAllowed({...config,environment:'development'}),false)
    const makeUser=async(role='admin',id=randomUUID(),{active=true,verified=true}={})=>{await db.query('INSERT INTO users (id,full_name,email,role,is_active,email_verified_at) VALUES ($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() ELSE NULL END)',[id,'Isolated payout user',`${id}@example.invalid`,role,active,verified]);return id}
    await makeUser('admin',approver)
    await makeUser('admin',adminApprover)
    const bank=async(user)=> (await db.query(`INSERT INTO account_payout_methods (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country,is_default) VALUES ($1,'Test owner','test-encrypted-iban','test-encrypted-bic','6789','ABCD','FR',true) RETURNING *`,[user])).rows[0]
    const authorize=async(user,bankRow,environment='staging')=>db.query(`INSERT INTO payout_verification_permissions (superhost_id,environment,bank_account_id,provider_account_id,provider_bank_id,funding_account,accounting_policy_reference,approved_by,enabled) VALUES ($1,$2,$3,$4,'ba_isolated','TEST_ONLY_FUNDS','ISOLATED_POLICY',$5,true)`,[user,environment,bankRow.id,`acct_${user.replaceAll('-','')}`,approver])
    let transfers=0,payouts=0,notices=0,mode='normal',payoutState='pending'
    const created=new Map()
    const provider={
      async check(){if(mode==='precheck')throw new Error('test precheck')},
      async transfer(row){transfers++;if(mode==='transfer_timeout')throw new Error('timeout');return {id:`tr_${row.id}`}},
      async payout(row){payouts++;if(mode==='amount_rejected')throw Object.assign(new Error('provider rejection'),{param:'amount'});if(mode==='descriptor_rejected')throw Object.assign(new Error('provider rejection'),{param:'statement_descriptor'});const item={id:`po_${row.id}`,amount:100,currency:'eur',status:'pending',livemode:row.environment==='production',destination:row.provider_bank_id,metadata:{payoutVerificationId:row.id},statement_descriptor:'FOYALSTAYS.FR',balance_transaction:{fee:0}};created.set(row.id,item);if(mode==='payout_timeout')throw new Error('timeout');return item},
      async retrieve(row){return {...created.get(row.id),status:payoutState}},
      async find(row){return created.has(row.id)?{...created.get(row.id),status:payoutState}:null},
    }
    const service=createPayoutVerificationService({db,config,getProvider:()=>provider,notify:async()=>{notices++;return true}})
    const recent={authIssuedAt:Math.floor(Date.now()/1000),confirmedAmountCents:100,confirmedFeeCents:0}
    const principalAdmin=await makeUser('admin'),principalBank=await bank(principalAdmin)
    await assert.rejects(service.start(principalAdmin,recent),error=>error.code==='NOT_AUTHORIZED')
    const user=await makeUser();const b=await bank(user);await authorize(user,b)
    await assert.rejects(service.start(user,{authIssuedAt:1}),error=>error.code==='RECENT_AUTH_REQUIRED')
    const results=await Promise.allSettled(Array.from({length:8},()=>service.start(user,recent)))
    assert.equal(results.filter(result=>result.status==='fulfilled').length,1)
    assert.equal(transfers,1);assert.equal(payouts,1)
    let row=(await service.snapshot(user)).test
    assert.equal(row.status,'PENDING');assert.equal(row.amount_cents,100);assert.equal(row.currency,'EUR');assert.equal(row.statement_descriptor,'FOYALSTAYS.FR')
    assert.equal((await db.query('SELECT count(*)::int AS count FROM financial_transactions')).rows[0].count,0)
    payoutState='paid'
    const event={id:'evt_paid',type:'payout.paid',account:row.provider_account_id,livemode:false,data:{object:{id:row.provider_payout_id,amount:100,currency:'eur',destination:row.provider_bank_id,metadata:{payoutVerificationId:row.id}}}}
    assert.equal(await service.webhook(event),true);await service.webhook(event)
    row=(await service.snapshot(user)).test
    assert.equal(row.status,'SUCCEEDED');assert.ok(row.success_locked_at);assert.equal(row.reconciliation_status,'matched');assert.equal(notices,1)
    assert.equal((await db.query('SELECT count(*)::int AS count FROM financial_transactions')).rows[0].count,1)
    assert.equal((await db.query('SELECT kind,amount_cents FROM financial_transactions')).rows[0].amount_cents,-100)
    await assert.rejects(service.start(user,recent),error=>error.code==='ALREADY_REQUESTED')
    for(const sql of ["UPDATE payout_verification_tests SET success_locked_at=NULL WHERE id=$1","DELETE FROM payout_verification_tests WHERE id=$1"])await assert.rejects(db.query(sql,[row.id]))
    const restarted=createPayoutVerificationService({db,config,getProvider:()=>provider})
    await assert.rejects(restarted.start(user,recent),error=>error.code==='ALREADY_REQUESTED')
    await db.query("UPDATE account_payout_methods SET status='detached',is_default=false WHERE id=$1",[b.id]);await bank(user)
    await assert.rejects(service.start(user,recent),error=>error.code==='ALREADY_REQUESTED')
    for(const bad of [{...event,id:'evt_bad_account',account:'acct_other'},{...event,id:'evt_bad_mode',livemode:true}])await assert.rejects(service.webhook(bad))
    await assert.rejects(service.applyPayout(row,{...created.get(row.id),amount:51,status:'paid'}))
    await assert.rejects(service.applyPayout(row,{...created.get(row.id),currency:'usd',status:'paid'}))
    await service.webhook({...event,id:'evt_old_pending',type:'payout.updated'})
    assert.equal((await service.snapshot(user)).test.status,'SUCCEEDED')
    payoutState='failed';await service.webhook({...event,id:'evt_returned',type:'payout.failed'})
    assert.equal((await service.snapshot(user)).test.status,'REVERSED');assert.ok((await service.snapshot(user)).test.success_locked_at)
    await assert.rejects(service.start(user,recent))
    assert.equal((await db.query('SELECT sum(amount_cents)::int AS sum FROM financial_transactions')).rows[0].sum,0)
    payoutState='paid';await service.webhook({...event,id:'evt_stale_paid'})
    assert.equal((await service.snapshot(user)).test.status,'REVERSED')
    const timeoutUser=await makeUser();const timeoutBank=await bank(timeoutUser);await authorize(timeoutUser,timeoutBank)
    mode='payout_timeout';const uncertain=await service.start(timeoutUser,recent)
    assert.equal(uncertain.status,'RECONCILIATION_REQUIRED')
    const beforeReconcile=transfers
    mode='normal';payoutState='paid';await service.reconcile(timeoutUser)
    assert.equal((await service.snapshot(timeoutUser)).test.status,'SUCCEEDED');assert.equal(transfers,beforeReconcile)
    const failedUser=await makeUser();const failedBank=await bank(failedUser);await authorize(failedUser,failedBank)
    mode='precheck';assert.equal((await service.start(failedUser,recent)).status,'FAILED')
    await assert.rejects(service.start(failedUser,{...recent,retry:true,approvedBy:failedUser}))
    mode='normal';await service.start(failedUser,{...recent,retry:true,approvedBy:approver})
    assert.equal((await service.snapshot(failedUser)).test.status,'PENDING')
    await assert.rejects(service.start(failedUser,{...recent,retry:true,approvedBy:approver}))
    const disabled=createPayoutVerificationService({db,config:{...config,enabled:false},getProvider:()=>provider})
    for(const [rejectedMode,code] of [['amount_rejected','PAYOUT_AMOUNT_REJECTED'],['descriptor_rejected','PAYOUT_DESCRIPTOR_REJECTED']]) {
      const rejectedUser=await makeUser();const rejectedBank=await bank(rejectedUser);await authorize(rejectedUser,rejectedBank)
      mode=rejectedMode;const rejected=await service.start(rejectedUser,recent)
      assert.equal(rejected.status,'RECONCILIATION_REQUIRED');assert.equal(rejected.failure_code,code)
      await assert.rejects(service.start(rejectedUser,recent))
    }
    mode='normal'
    await assert.rejects(disabled.start(await makeUser(),recent),error=>error.code==='EXECUTION_DISABLED')
    const noBudget=createPayoutVerificationService({db,config:{...config,budgetCents:100},getProvider:()=>provider})
    const budgetUser=await makeUser();const budgetBank=await bank(budgetUser);await authorize(budgetUser,budgetBank)
    await assert.rejects(noBudget.start(budgetUser,recent),error=>error.code==='BUDGET_EXCEEDED')
    const reservedBeforeRace=(await db.query("SELECT count(*)::int AS count FROM payout_verification_tests WHERE environment='staging' AND provider='stripe' AND NOT (status='FAILED' AND COALESCE(failure_code,'')='PRECHECK_FAILED' AND provider_transfer_id IS NULL AND provider_payout_id IS NULL AND success_locked_at IS NULL)")).rows[0].count
    const oneRemaining=createPayoutVerificationService({db,config:{...config,budgetCents:(reservedBeforeRace+1)*100},getProvider:()=>provider})
    const raceUsers=[await makeUser(),await makeUser()]
    for(const id of raceUsers)await authorize(id,await bank(id))
    const transfersBeforeRace=transfers
    const budgetRace=await Promise.allSettled(raceUsers.map(id=>oneRemaining.start(id,recent)))
    assert.equal(budgetRace.filter(result=>result.status==='fulfilled').length,1)
    assert.equal(budgetRace.filter(result=>result.status==='rejected'&&result.reason.code==='BUDGET_EXCEEDED').length,1)
    assert.equal(transfers,transfersBeforeRace+1)
    const unauthorized=await makeUser();await bank(unauthorized)
    await assert.rejects(service.start(unauthorized,recent),error=>error.code==='NOT_AUTHORIZED')
    await assert.rejects(service.start(await makeUser('host'),recent),error=>error.code==='FORBIDDEN')
    await assert.rejects(createPayoutVerificationService({db,config:{...config,environment:'production',stripeMode:'live'},getProvider:()=>provider}).start(await makeUser(),{simulation:true}),error=>error.code==='SIMULATION_FORBIDDEN')
    const local=createPayoutVerificationService({db,config:{...config,environment:'development',stripeMode:'disabled'},getProvider:()=>{throw new Error('Provider must never be called in local simulation')}})
    const simulated=await makeUser();await bank(simulated)
    assert.equal((await local.start(simulated,{simulation:true})).status,'SUCCEEDED')
    assert.equal((await local.snapshot(simulated)).test.provider,'simulation')
    await assert.rejects(local.start(simulated,{simulation:true}))
    // Isolated provider contract checks: no real Stripe calls.
    const adapterMock={accounts:{retrieve:async()=>({payouts_enabled:true,capabilities:{transfers:'active'}}),retrieveExternalAccount:async()=>({object:'bank_account',status:'verified',currency:'eur',last4:'6789',country:'FR'})},balance:{retrieve:async()=>({livemode:false,available:[{currency:'eur',amount:100}]})},balanceSettings:{retrieve:async()=>({payments:{payouts:{schedule:{interval:'manual'}}}})}}
    const adapter=stripeVerificationProvider(adapterMock,config)
    assert.equal((await adapter.check({provider_account_id:'acct_test',provider_bank_id:'ba_test'},b)).status,'verified')
    let transferArgs,payoutArgs
    adapterMock.transfers={create:async(...args)=>{transferArgs=args;return {id:'tr_contract'}}}
    adapterMock.payouts={create:async(...args)=>{payoutArgs=args;return {id:'po_contract',status:'pending'}}}
    await adapter.transfer(row);await adapter.payout(row)
    assert.equal(transferArgs[0].amount,100);assert.equal(transferArgs[0].currency,'eur')
    assert.equal(payoutArgs[0].amount,100);assert.equal(payoutArgs[0].currency,'eur');assert.equal(payoutArgs[0].statement_descriptor,'FOYALSTAYS.FR')
    assert.equal(payoutArgs[0].destination,row.provider_bank_id)
    assert.equal(payoutArgs[1].stripeAccount,row.provider_account_id)
    assert.notEqual(transferArgs[1].idempotencyKey,payoutArgs[1].idempotencyKey)
    adapterMock.balance.retrieve=async()=>({livemode:false,available:[]})
    await assert.rejects(adapter.check({},b),error=>error.code==='INSUFFICIENT_FUNDS')
    adapterMock.balance.retrieve=async()=>({livemode:true,available:[{currency:'eur',amount:100}]})
    await assert.rejects(adapter.check({},b),error=>error.code==='ENVIRONMENT_MISMATCH')
    adapterMock.accounts.retrieveExternalAccount=async()=>({object:'bank_account',status:'new',currency:'eur',last4:'6789',country:'FR'})
    await assert.rejects(adapter.check({},b),error=>error.code==='BANK_NOT_VERIFIED')
    adapterMock.accounts.retrieveExternalAccount=async()=>({object:'bank_account',status:'validated',currency:'eur',last4:'6789',country:'FR'})
    await assert.rejects(adapter.check({},b),error=>error.code==='BANK_NOT_VERIFIED')
    // Real Express authorization, immutable body and authenticated webhook integration.
    const server=await import('./index.js');stop=server.stopBackgroundTasksForTests
    let apiTransfers=0,apiPayouts=0
    const apiMock={...adapterMock,
      accounts:{retrieve:async()=>({payouts_enabled:true,capabilities:{transfers:'active'}}),retrieveExternalAccount:async()=>({object:'bank_account',status:'verified',currency:'eur',last4:'6789',country:'FR'})},
      balance:{retrieve:async()=>({livemode:false,available:[{currency:'eur',amount:100000}]})},
      transfers:{create:async(data)=>{apiTransfers++;assert.equal(data.amount,100);assert.equal(data.currency,'eur');return {id:`tr_api_${randomUUID()}`}}},
      payouts:{create:async(data,options)=>{apiPayouts++;assert.equal(data.amount,100);assert.equal(data.currency,'eur');assert.equal(data.statement_descriptor,'FOYALSTAYS.FR');assert.ok(options.stripeAccount.startsWith('acct_'));return {id:`po_api_${randomUUID()}`,status:'pending'}}},
      webhooks:{constructEvent:(_body,signature)=>{
        if(signature!=='valid')throw new Error('invalid signature')
        return {id:'evt_ignored',type:'payout.created',livemode:false,data:{object:{metadata:{}}}}
      }},
    }
    server.setStripeClientForTests(apiMock)
    server.setPayoutVerificationNotifierForTests(async()=>true)
    api=server.app.listen(0,'127.0.0.1');await new Promise(resolve=>api.once('listening',resolve))
    const base=`http://127.0.0.1:${api.address().port}`
    const token=id=>jwt.sign({sub:id},env.JWT_SECRET,{issuer:'foyaltoloman-api',expiresIn:'1h'})
    const request=(path,method='GET',body,id=approver)=>fetch(`${base}/api/admin/payout-verification${path}`,{method,headers:{'content-type':'application/json',...(id?{authorization:`Bearer ${token(id)}`}:{})},...(body?{body:JSON.stringify(body)}:{})})
    assert.equal((await request('','GET',null,null)).status,401)
    const ordinary=await makeUser('user');assert.equal((await request('','GET',null,ordinary)).status,403)
    assert.equal((await request('','POST',{amount:51})).status,400)
    await bank(approver)
    const payload=await (await request('')).json()
    assert.equal(payload.bank.iban_last4,'6789');assert.ok(!JSON.stringify(payload).includes('test-encrypted'))
    assert.equal((await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0})).status,403)
    assert.equal((await request('/simulate','POST',{outcome:'success'})).status,201)
    assert.equal((await request('/simulate','POST',{outcome:'success'})).status,409)
    assert.equal((await request('/supervision')).status,200)
    const beneficiary=await makeUser(),beneficiaryBank=await bank(beneficiary)
    const adminWithoutBank=await makeUser('admin')
    const bankMissing=await (await request('','GET',null,adminWithoutBank)).json()
    assert.equal(bankMissing.bank,null);assert.ok(bankMissing.eligibility.includes('Compte bancaire manquant'))
    const adminSnapshot=await (await request('','GET',null,principalAdmin)).json()
    assert.equal(adminSnapshot.bank.id,principalBank.id);assert.equal(adminSnapshot.canExecute,false)
    assert.equal(adminSnapshot.canApprove,false);assert.equal(adminSnapshot.canAuthorizeRetry,false);assert.equal(adminSnapshot.canSupervise,false)
    assert.ok(adminSnapshot.eligibilityReasons.some(reason=>reason.includes('autorisation bancaire explicite')))
    assert.ok(adminSnapshot.eligibilityReasons.some(reason=>reason.includes('Aucun compte Stripe')))
    const beneficiarySnapshot=await (await request(`?userId=${principalAdmin}`,'GET',null,beneficiary)).json()
    assert.equal(beneficiarySnapshot.bank.id,beneficiaryBank.id)
    assert.equal(beneficiarySnapshot.canSupervise,false);assert.equal(beneficiarySnapshot.canApprove,false)
    assert.ok(!JSON.stringify(beneficiarySnapshot).includes(principalBank.id))
    assert.equal((await request('/supervision','GET',null,beneficiary)).status,403)
    assert.equal((await request('/supervision','GET',null,principalAdmin)).status,403)
    assert.equal((await request('/supervision','GET',null,adminApprover)).status,200)
    const testPath=`/${payload.test?.id||randomUUID()}/authorize-retry`
    for(const id of [beneficiary,principalAdmin]) {
      assert.equal((await request(testPath,'POST',{},id)).status,403)
      assert.equal((await request(`/permissions/${principalAdmin}`,'PUT',{},id)).status,403)
    }
    const inactiveAdmin=await makeUser('admin',randomUUID(),{active:false})
    const unverifiedAdmin=await makeUser('admin',randomUUID(),{verified:false})
    const hostAccount=await makeUser('host')
    const routes=[['','GET'],['','POST'],['/simulate','POST'],['/reconcile','POST'],['/check','POST'],['/supervision','GET'],[`/permissions/${principalAdmin}`,'PUT'],[testPath,'POST']]
    for(const id of [ordinary,hostAccount,inactiveAdmin,unverifiedAdmin])for(const [path,method] of routes)assert.equal((await request(path,method,method==='GET'?null:{},id)).status,403)
    assert.equal((await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0},principalAdmin)).status,403)
    assert.equal((await request('/check','POST',{},principalAdmin)).status,409)
    assert.equal((await request('/reconcile','POST',{},principalAdmin)).status,404)
    assert.equal(apiTransfers,0);assert.equal(apiPayouts,0)
    const permissionInput={bankAccountId:principalBank.id,providerAccountId:`acct_${principalAdmin.replaceAll('-','')}`,providerBankId:'ba_isolated',fundingAccount:'ISOLATED_FUNDS',accountingPolicyReference:'ISOLATED_ADMIN_POLICY',enabled:true}
    assert.equal((await request(`/permissions/${principalAdmin}`,'PUT',{...permissionInput,bankAccountId:beneficiaryBank.id},adminApprover)).status,409)
    assert.equal((await request(`/permissions/${principalAdmin}`,'PUT',permissionInput,adminApprover)).status,200)
    const eligibleAdmin=await (await request('','GET',null,principalAdmin)).json()
    assert.equal(eligibleAdmin.canExecute,false) // Corporate UI never executes Connect.
    assert.equal((await request('','POST',{amount:500},principalAdmin)).status,400)
    const adminExecution=await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0},principalAdmin)
    assert.equal(adminExecution.status,409)
    assert.equal((await adminExecution.json()).code,'DIRECT_REQUIRED')
    assert.equal(apiTransfers,0);assert.equal(apiPayouts,0)
    const ordinaryPayouts=await fetch(`${base}/api/admin/payouts`,{headers:{authorization:`Bearer ${token(approver)}`}})
    assert.equal(ordinaryPayouts.status,200)
    assert.equal((await ordinaryPayouts.json()).capabilities.canExecute,false)
    const ordinaryWrite=await fetch(`${base}/api/admin/payouts`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token(approver)}`},body:JSON.stringify({payments:[]})})
    assert.equal(ordinaryWrite.status,503)
    assert.equal((await db.query('SELECT count(*)::int AS count FROM payouts')).rows[0].count,0)
    assert.equal(apiTransfers,0);assert.equal(apiPayouts,0)
    assert.equal((await db.query('SELECT role FROM users WHERE id=$1',[principalAdmin])).rows[0].role,'admin')
    assert.equal((await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0},principalAdmin)).status,409)
    assert.equal(apiTransfers,0)
    const adminSimulation=await makeUser('admin');await bank(adminSimulation)
    assert.equal((await request('/simulate','POST',{outcome:'success'},adminSimulation)).status,201)
    assert.equal((await request('/simulate','POST',{outcome:'success'},adminSimulation)).status,409)
    const lockedAdmin=await (await request('','GET',null,adminSimulation)).json()
    assert.ok(lockedAdmin.eligibility.includes('déjà été effectué'));assert.equal(lockedAdmin.canExecute,false)
    assert.equal((await fetch(`${base}/api/stripe/webhook`,{method:'POST',headers:{'content-type':'application/json','stripe-signature':'invalid'},body:'{}'})).status,400)
    assert.equal((await fetch(`${base}/api/stripe/webhook`,{method:'POST',headers:{'content-type':'application/json','stripe-signature':'valid'},body:'{}'})).status,200)
  }finally{
    if(api)await new Promise(resolve=>api.close(resolve))
    if(stop)await stop()
    if(db)await db.end()
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
    await admin.end()
  }
})
