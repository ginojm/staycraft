import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile,readdir} from 'node:fs/promises'
import pg from 'pg'
let createPayoutVerificationService

async function database(run,{historical=false}={}){
  const control=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await control.connect()
  const name='staycraft_company_'+randomUUID().replaceAll('-','')
  let db
  try{
    await control.query('CREATE DATABASE "'+name+'"')
    const url=new URL(process.env.TEST_DATABASE_URL);url.pathname='/'+name
    db=new pg.Pool({connectionString:url.href})
    process.env.DATABASE_URL=url.href
    createPayoutVerificationService=(await import('./payout-verification.js')).createPayoutVerificationService
    const files=(await readdir(new URL('./migrations/',import.meta.url))).filter(file=>file.endsWith('.sql')).sort()
    for(const file of files){if(historical&&file.startsWith('048_'))break;await db.query(await readFile(new URL('./migrations/'+file,import.meta.url),'utf8'))}
    await run(db)
  }finally{if(db)await db.end();await control.query('DROP DATABASE IF EXISTS "'+name+'"');await control.end()}
}
async function actor(db){
  const id=randomUUID()
  await db.query("INSERT INTO users (id,full_name,email,role,is_active,email_verified_at) VALUES ($1,'Company test admin',$2,'admin',true,now())",[id,id+'@example.invalid'])
  const bank=(await db.query("INSERT INTO account_payout_methods (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country,is_default) VALUES ($1,'GINOT-IMMO SAS','test-only-encrypted-iban','test-only-encrypted-bic','2836','ABCD','FR',true) RETURNING id",[id])).rows[0].id
  return {id,bank}
}
const configuration=ids=>({environment:'production',stripeMode:'live',enabled:true,paymentsEnabled:true,ownFundsApproved:true,budgetCents:1000,maxFeeCents:0,approvers:ids})
const confirmation=()=>({authIssuedAt:Math.floor(Date.now()/1000),confirmedAmountCents:100,confirmedFeeCents:0})
const paid=row=>({id:row.provider_payout_id||'po_company_test',amount:row.amount_cents,currency:'eur',status:'paid',livemode:true,destination:row.provider_bank_id,metadata:{payoutVerificationId:row.id},statement_descriptor:'FOYALSTAYS.FR',balance_transaction:{fee:0}})

test('company lock backfills real historical 50-cent successes without changing amount, keys or receipts',{skip:!process.env.TEST_DATABASE_URL},async()=>database(async db=>{
  const original=await actor(db),other=await actor(db),id=randomUUID()
  await db.query(`INSERT INTO payout_verification_tests (id,superhost_id,bank_account_id,bank_last4,provider,payout_mode,provider_account_id,provider_bank_id,provider_payout_id,idempotency_key,status,succeeded_at,success_locked_at,amount_cents,environment,funding_account,accounting_policy_reference,requested_at)
    VALUES ($1,$2,$3,'2836','stripe','STRIPE_DIRECT','acct_old','ba_old','po_old','historical-key','SUCCEEDED',now()-interval '1 day',now()-interval '1 day',50,'production','OLD_APPROVED_FUNDS','OLD_APPROVED_POLICY',now()-interval '2 days')`,[id,original.id,original.bank])
  await db.query(await readFile(new URL('./migrations/048_company_bank_verification.sql',import.meta.url),'utf8'))
  const row=(await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[id])).rows[0]
  assert.equal(row.amount_cents,50);assert.equal(row.idempotency_key,'historical-key');assert.equal(row.receipt_confirmed_at,null)
  const rights=(await db.query('SELECT * FROM payout_verification_company_rights')).rows[0]
  assert.equal(rights.active_test_id,id);assert.ok(rights.consumed_at)
  let writes=0
  const service=createPayoutVerificationService({db,config:configuration([original.id,other.id]),getProvider:()=>({retrieve:async()=>paid(row),payout:async()=>{writes++;throw new Error('No new money allowed')}})})
  await assert.rejects(service.start(other.id,confirmation()),error=>error.code==='COMPANY_TEST_LOCKED')
  await assert.rejects(db.query('UPDATE payout_verification_tests SET amount_cents=100 WHERE id=$1',[id]))
  await assert.rejects(db.query('DELETE FROM payout_verification_company_rights'))
  await service.reconcile(original.id)
  const entry=(await db.query('SELECT amount_cents FROM financial_transactions')).rows[0]
  assert.equal(entry.amount_cents,-50)
  await service.confirmReceipt(original.id,{received:true,receivedOn:new Date().toISOString().slice(0,10),authIssuedAt:Math.floor(Date.now()/1000)})
  assert.ok((await service.snapshot(other.id)).test.receipt_confirmed_at)
  assert.equal((await db.query('SELECT amount_cents FROM payout_verification_tests WHERE id=$1',[id])).rows[0].amount_cents,50)
  assert.equal(writes,0)
},{historical:true}))

test('production right is company-global through races, timeout, bank receipt, late failure and new administrator',{skip:!process.env.TEST_DATABASE_URL},async()=>database(async db=>{
  const first=await actor(db),second=await actor(db)
  const config=configuration([first.id,second.id])
  for(const person of [first,second])await db.query(`INSERT INTO payout_verification_permissions (superhost_id,environment,bank_account_id,provider_account_id,provider_bank_id,funding_account,accounting_policy_reference,approved_by,enabled,payout_mode,bank_fingerprint,bank_review_reference,provider_verified_at)
    VALUES ($1,'production',$2,$3,'ba_company','OWN_FUNDS_APPROVED_TEST','INTERNAL_POLICY_TEST',$1,true,'STRIPE_DIRECT','fp_company_test','explicit-review-test',now())`,[person.id,person.bank,'acct_'+person.id.replaceAll('-','')])
  let calls=0,payout
  const provider={check:async()=>{},transfer:async()=>{throw new Error('Direct must never transfer')},payout:async row=>{calls++;payout={...paid(row),status:'pending'};throw new Error('Simulated network interruption after provider creation')},find:async()=>payout,retrieve:async()=>payout}
  const service=createPayoutVerificationService({db,config,getProvider:()=>provider})
  const stage=createPayoutVerificationService({db,config:{...config,environment:'staging',stripeMode:'test'},getProvider:()=>{throw new Error('Simulation must not call provider')}})
  assert.equal((await stage.start(first.id,{simulation:true})).status,'SUCCEEDED')
  const requests=await Promise.allSettled([service.start(first.id,confirmation()),service.start(second.id,confirmation())])
  assert.equal(requests.filter(item=>item.status==='fulfilled').length,1)
  assert.equal(requests.filter(item=>item.status==='rejected'&&item.reason.code==='COMPANY_TEST_LOCKED').length,1)
  assert.equal(calls,1)
  const request=requests.find(item=>item.status==='fulfilled').value
  assert.equal(request.status,'RECONCILIATION_REQUIRED');assert.equal(request.amount_cents,100)
  assert.equal((await db.query('SELECT count(*)::int AS n FROM payout_verification_company_rights')).rows[0].n,1)
  const owner=request.superhost_id
  assert.equal((await service.reconcile(owner)).status,'PENDING');assert.equal(calls,1)
  payout={...payout,status:'paid'};await service.reconcile(owner)
  assert.ok((await service.snapshot(owner)).test.success_locked_at)
  assert.equal((await service.snapshot(owner)).test.receipt_confirmed_at,null)
  const other=owner===first.id?second.id:first.id
  await service.confirmReceipt(other,{received:true,receivedOn:new Date().toISOString().slice(0,10),authIssuedAt:Math.floor(Date.now()/1000)})
  assert.ok((await service.snapshot(other)).test.receipt_confirmed_at)
  assert.equal((await db.query('SELECT amount_cents FROM financial_transactions')).rows[0].amount_cents,-100)
  const third=await actor(db)
  const restarted=createPayoutVerificationService({db,config:configuration([...config.approvers,third.id]),getProvider:()=>provider})
  await assert.rejects(restarted.start(third.id,confirmation()),error=>error.code==='COMPANY_TEST_LOCKED')
  payout={...payout,status:'failed'};await service.reconcile(owner)
  const reversed=(await service.snapshot(owner)).test
  assert.equal(reversed.status,'REVERSED');assert.ok(reversed.receipt_confirmed_at)
  assert.ok((await db.query('SELECT consumed_at FROM payout_verification_company_rights')).rows[0].consumed_at)
  await assert.rejects(service.start(other,confirmation()),error=>error.code==='COMPANY_TEST_LOCKED')
  assert.equal(calls,1)
}))

test('a historical unexecuted 50-cent failure needs explicit new 100-cent authorization and keeps old record intact',{skip:!process.env.TEST_DATABASE_URL},async()=>database(async db=>{
  const owner=await actor(db),oldId=randomUUID()
  await db.query(`INSERT INTO payout_verification_tests (id,superhost_id,bank_account_id,bank_last4,provider,idempotency_key,status,failure_code,amount_cents,environment)
    VALUES ($1,$2,$3,'2836','stripe','old-failed-key','FAILED','PRECHECK_FAILED',50,'production')`,[oldId,owner.id,owner.bank])
  await db.query(await readFile(new URL('./migrations/048_company_bank_verification.sql',import.meta.url),'utf8'))
  await db.query(`INSERT INTO payout_verification_permissions (superhost_id,environment,bank_account_id,provider_account_id,provider_bank_id,funding_account,accounting_policy_reference,approved_by,enabled,payout_mode,bank_fingerprint,bank_review_reference,provider_verified_at)
    VALUES ($1,'production',$2,'acct_reapproved','ba_reapproved','OWN_FUNDS_APPROVED_TEST','INTERNAL_POLICY_TEST',$1,true,'STRIPE_DIRECT','fp_reviewed','actual-review-test',now())`,[owner.id,owner.bank])
  let calls=0
  const service=createPayoutVerificationService({db,config:configuration([owner.id]),getProvider:()=>({check:async()=>{},payout:async row=>{calls++;assert.equal(row.amount_cents,100);return {id:'po_reapproved',status:'pending'}}})})
  await assert.rejects(service.start(owner.id,confirmation()),error=>error.code==='COMPANY_TEST_LOCKED')
  const next=await service.start(owner.id,{...confirmation(),retry:true,approvedBy:owner.id})
  assert.notEqual(next.id,oldId);assert.equal(next.amount_cents,100);assert.equal(calls,1)
  const historical=(await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[oldId])).rows[0]
  assert.equal(historical.amount_cents,50);assert.equal(historical.idempotency_key,'old-failed-key');assert.equal(historical.status,'FAILED')
  assert.equal((await db.query('SELECT active_test_id FROM payout_verification_company_rights')).rows[0].active_test_id,next.id)
},{historical:true}))
