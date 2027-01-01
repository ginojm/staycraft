import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'
import Stripe from 'stripe'
import {stripeVerificationProvider} from './payout-verification-provider.js'

const config={environment:'staging',maxFeeCents:0}
const bank={id:'local',holder_name:'GINOT-IMMO SAS',iban_last4:'2836',bank_country:'FR'}
const permission={payout_mode:'STRIPE_DIRECT',provider_account_id:'acct_principal',provider_bank_id:'ba_direct',bank_review_reference:'TEST_ONLY_REVIEW'}
const external={id:'ba_direct',object:'bank_account',status:'verified',currency:'eur',country:'FR',last4:'2836',fingerprint:'fp_test_only',account_holder_name:'GINOT-IMMO SAS'}
const account=()=>({id:'acct_principal',payouts_enabled:true,company:{name:'GINOT-IMMO SAS'},external_accounts:{data:[external],has_more:false}})

test('installed Stripe 23 SDK supports own-account GET and direct payout endpoint without Connect scope',async()=>{
  const stripe=new Stripe('sk_test_mock_only')
  let observed
  stripe.accounts._makeRequest=(method,path)=>{observed={method,path};return Promise.resolve({id:'acct_principal'})}
  await stripe.accounts.retrieve(null)
  assert.deepEqual(observed,{method:'GET',path:'/v1/account'})
  stripe.payouts._makeRequest=(method,path,data,options)=>{observed={method,path,data,options};return Promise.resolve({id:'po_mock'})}
  await stripeVerificationProvider(stripe,config).payout({...permission,id:'test',idempotency_key:'persistent'})
  assert.equal(observed.method,'POST');assert.equal(observed.path,'/v1/payouts')
  assert.equal(observed.data.destination,'ba_direct');assert.equal(observed.data.amount,100)
  assert.equal(observed.data.currency,'eur');assert.equal(observed.data.method,'standard');assert.equal(observed.data.statement_descriptor,'FOYALSTAYS.FR')
  assert.ok(!('stripeAccount' in observed.options))
})

test('direct bank identity requires principal identity, explicit bank, fingerprint and holder, not just last4',async()=>{
  const api={accounts:{retrieve:async()=>account(),retrieveExternalAccount:async()=>{throw new Error('inaccessible')}},balance:{retrieve:async()=>({livemode:false,available:[{currency:'eur',amount:100}]})},balanceSettings:{retrieve:()=>{throw new Error('Must not inspect or change direct payout schedule')}}}
  const provider=stripeVerificationProvider(api,config)
  assert.equal((await provider.check(permission,bank)).bankFingerprint,external.fingerprint)
  api.accounts.retrieve=async()=>({...account(),company:undefined,business_profile:{name:'FoyalStays'}})
  assert.equal((await provider.check(permission,bank)).status,'verified')
  api.accounts.retrieve=async()=>account()
  assert.throws(()=>provider.transfer(permission),error=>error.code==='DIRECT_TRANSFER_FORBIDDEN')
  await assert.rejects(provider.check({...permission,provider_bank_id:'ba_unknown'},bank),error=>error.code==='BANK_VISIBILITY_INSUFFICIENT')
  await assert.rejects(provider.check({...permission,bank_fingerprint:'different'},bank),error=>error.code==='BANK_FINGERPRINT_MISMATCH')
  await assert.rejects(provider.check(permission,{...bank,holder_name:'Other company'}),error=>error.code==='BANK_IDENTITY_INSUFFICIENT')
  await assert.rejects(provider.check({...permission,provider_account_id:'acct_other'},bank),error=>error.code==='PRINCIPAL_ACCOUNT_MISMATCH')
  api.accounts.retrieve=async()=>({...account(),external_accounts:{data:[{...external,fingerprint:null}]}})
  await assert.rejects(provider.check(permission,bank),error=>error.code==='BANK_IDENTITY_INSUFFICIENT')
})

test('Stripe Direct end-to-end: explicit approval, no Transfer, signed principal webhooks, ledger and permanent lock', {skip:!process.env.TEST_DATABASE_URL},async()=>{
  const administrator=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await administrator.connect()
  const name=`staycraft_direct_${randomUUID().replaceAll('-','')}`
  let db,api,stop
  try{
    await administrator.query(`CREATE DATABASE "${name}"`)
    const url=new URL(process.env.TEST_DATABASE_URL);url.pathname=`/${name}`
    const approver=randomUUID(),beneficiary=randomUUID()
    const env={...process.env,DATABASE_URL:url.href,APP_ENV:'staging',STRIPE_MODE:'test',ENABLE_STRIPE_PAYMENTS:'true',ENABLE_PAYOUTS:'false',ENABLE_PAYOUT_TEST:'true',PAYOUT_TEST_OWN_FUNDS_APPROVED:'true',PAYOUT_TEST_BUDGET_CENTS:'100',PAYOUT_TEST_MAX_FEE_CENTS:'0',PAYOUT_TEST_APPROVER_IDS:approver,STRIPE_SECRET_KEY:'sk_test_mock_only',STRIPE_PUBLISHABLE_KEY:'pk_test_mock_only',STRIPE_WEBHOOK_SECRET:'whsec_direct_mock_only',JWT_SECRET:'direct_isolated_jwt_secret_12345678901234567890',NODE_ENV:'test',STAYCRAFT_TEST_NO_LISTEN:'1',ENABLE_CALENDAR_SYNC:'false',ENABLE_SCHEDULED_MESSAGES:'false'}
    const migration=spawnSync(process.execPath,['server/migrate.js'],{env,encoding:'utf8'});assert.equal(migration.status,0,migration.stderr)
    Object.assign(process.env,env);db=(await import('./db.js')).pool
    for(const id of [approver,beneficiary])await db.query("INSERT INTO users (id,full_name,email,role,is_active,email_verified_at) VALUES ($1,'Isolated direct admin',$2,'admin',true,now())",[id,`${id}@example.invalid`])
    const localBank=(await db.query("INSERT INTO account_payout_methods (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country,is_default) VALUES ($1,'GINOT-IMMO SAS','test-only-encrypted-iban','test-only-encrypted-bic','2836','ABCD','FR',true) RETURNING id",[beneficiary])).rows[0].id
    await assert.rejects(db.query(`INSERT INTO payout_verification_permissions (superhost_id,environment,bank_account_id,provider_account_id,provider_bank_id,funding_account,accounting_policy_reference,approved_by,payout_mode) VALUES ($1,'staging',$2,'acct_principal','ba_direct','TEST_ONLY','TEST_ONLY',$3,'STRIPE_DIRECT')`,[beneficiary,localBank,approver]),error=>error.code==='23514')
    let payoutCalls=0,transfers=0,settings=0,currentPayout=null,principalId='acct_principal'
    const signatureClient=new Stripe('sk_test_mock_only')
    const mock={accounts:{retrieve:async id=>{assert.equal(id,null);return {...account(),id:principalId}},retrieveExternalAccount:async()=>{throw new Error('No external fallback expected')}},
      balance:{retrieve:async()=>({livemode:false,available:[{currency:'eur',amount:1000}]})},
      balanceSettings:{retrieve:async()=>{settings++;throw new Error('No direct schedule changes')}},transfers:{create:async()=>{transfers++;throw new Error('No direct Transfer')}},
      payouts:{create:async(data,options)=>{payoutCalls++;assert.ok(!options.stripeAccount);assert.equal(data.amount,100);assert.equal(data.destination,'ba_direct');currentPayout={...data,id:'po_direct_test',status:'pending',livemode:false,balance_transaction:{fee:0}};return currentPayout},retrieve:async(_id,_params,options)=>{assert.ok(!options.stripeAccount);return currentPayout},list:async function*(){yield currentPayout}},
      webhooks:signatureClient.webhooks}
    const server=await import('./index.js');stop=server.stopBackgroundTasksForTests;server.setStripeClientForTests(mock);server.setPayoutVerificationNotifierForTests(async()=>true)
    api=server.app.listen(0,'127.0.0.1');await new Promise(resolve=>api.once('listening',resolve))
    const base=`http://127.0.0.1:${api.address().port}`
    const token=id=>jwt.sign({sub:id},env.JWT_SECRET,{issuer:'foyaltoloman-api',expiresIn:'1h'})
    const request=(path,method='GET',body,id=beneficiary)=>fetch(`${base}/api/admin/payout-verification${path}`,{method,headers:{'content-type':'application/json',authorization:`Bearer ${token(id)}`},...(body?{body:JSON.stringify(body)}:{})})
    assert.equal((await request('/principal-account')).status,403)
    const info=await (await request('/principal-account','GET',null,approver)).json()
    assert.equal(info.id,'acct_principal');assert.equal(info.banks[0].last4,'2836');assert.ok(!JSON.stringify(info).includes('fp_test_only'))
    assert.equal((await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0})).status,403)
    const approval={payoutMode:'STRIPE_DIRECT',bankAccountId:localBank,providerAccountId:'acct_principal',providerBankId:'ba_direct',bankReviewReference:'TEST_ONLY_DASHBOARD_REVIEW',bankReviewConfirmed:true,fundingAccount:'OWN_FUNDS_TEST_ONLY',accountingPolicyReference:'INTERNAL_MOVEMENT_APPROVED_TEST_ONLY',enabled:true}
    assert.equal((await request(`/permissions/${beneficiary}`,'PUT',{...approval,bankReviewConfirmed:false},approver)).status,409)
    assert.equal((await request(`/permissions/${beneficiary}`,'PUT',{...approval,providerAccountId:'acct_other'},approver)).status,409)
    const oldToken=jwt.sign({sub:approver,iat:Math.floor(Date.now()/1000)-600},env.JWT_SECRET,{issuer:'foyaltoloman-api',expiresIn:'1h'})
    assert.equal((await fetch(`${base}/api/admin/payout-verification/permissions/${beneficiary}`,{method:'PUT',headers:{'content-type':'application/json',authorization:`Bearer ${oldToken}`},body:JSON.stringify(approval)})).status,401)
    assert.equal((await request(`/permissions/${beneficiary}`,'PUT',approval,approver)).status,200)
    const linked=await (await request('')).json()
    assert.equal(linked.providerAccount.mode,'STRIPE_DIRECT');assert.equal(linked.providerAccount.status,'Rattaché')
    const concurrent=await Promise.all([request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0}),request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0})])
    assert.deepEqual(concurrent.map(response=>response.status).sort(),[201,409])
    assert.equal(payoutCalls,1);assert.equal(transfers,0);assert.equal(settings,0)
    const pending=await (await request('')).json();assert.equal(pending.test.status,'PENDING');assert.equal(pending.test.payout_mode,'STRIPE_DIRECT')
    const send=async(event,invalid=false)=>{const body=JSON.stringify(event);const signature=invalid?'bad':signatureClient.webhooks.generateTestHeaderString({payload:body,secret:env.STRIPE_WEBHOOK_SECRET});return fetch(`${base}/api/stripe/webhook`,{method:'POST',headers:{'content-type':'application/json','stripe-signature':signature},body})}
    const paid={id:'evt_direct_paid',type:'payout.paid',livemode:false,data:{object:{...currentPayout,status:'paid'}}}
    assert.equal((await send(paid,true)).status,400)
    assert.equal((await send({...paid,id:'evt_wrong_scope',account:'acct_connected_other'})).status,400)
    assert.equal((await send({...paid,id:'evt_wrong_amount',data:{object:{...paid.data.object,amount:51}}})).status,400)
    currentPayout={...currentPayout,status:'paid'}
    principalId='acct_wrong';assert.equal((await send(paid)).status,409);principalId='acct_principal'
    assert.equal((await send(paid)).status,200);assert.equal((await send(paid)).status,200)
    const success=await (await request('')).json();assert.equal(success.test.status,'SUCCEEDED');assert.ok(success.test.success_locked_at)
    assert.equal(success.bankVerified,false)
    const receipt=await request('/confirm-receipt','POST',{received:true,receivedOn:new Date().toISOString().slice(0,10)})
    assert.equal(receipt.status,200)
    assert.equal((await (await request('')).json()).bankVerified,true)
    const test=(await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[success.test.id])).rows[0]
    assert.equal(test.provider_transfer_id,null)
    const entry=(await db.query('SELECT * FROM financial_transactions')).rows
    assert.equal(entry.length,1);assert.equal(entry[0].kind,'adjustment');assert.equal(entry[0].metadata.movementType,'internal_transfer');assert.equal(entry[0].reservation_id,null)
    assert.equal((await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0})).status,409)
    await assert.rejects(db.query("UPDATE payout_verification_tests SET payout_mode='STRIPE_CONNECT' WHERE id=$1",[test.id]))
    currentPayout={...currentPayout,status:'failed'};assert.equal((await send({...paid,id:'evt_direct_returned',type:'payout.failed',data:{object:currentPayout}})).status,200)
    const returned=await (await request('')).json()
    assert.equal(returned.test.status,'REVERSED');assert.equal(returned.bankVerified,false)
    assert.equal((await request('','POST',{confirmedAmountCents:100,confirmedFeeCents:0})).status,409)
    assert.equal(payoutCalls,1);assert.equal(transfers,0)
  }finally{if(api)await new Promise(resolve=>api.close(resolve));if(stop)await stop();if(db)await db.end();await administrator.query(`DROP DATABASE IF EXISTS "${name}"`);await administrator.end()}
})
