import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

test('guided bank setup resolves technical references server-side and receipt completes verification',{skip:!process.env.TEST_DATABASE_URL},async()=>{
  const control=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await control.connect()
  const name='staycraft_setup_'+randomUUID().replaceAll('-','');let db,api,stop
  try{
    await control.query('CREATE DATABASE "'+name+'"')
    const url=new URL(process.env.TEST_DATABASE_URL);url.pathname='/'+name
    const owner=randomUUID()
    const env={...process.env,DATABASE_URL:url.href,APP_ENV:'staging',STRIPE_MODE:'test',ENABLE_STRIPE_PAYMENTS:'true',ENABLE_PAYOUTS:'false',ENABLE_PAYOUT_TEST:'true',PAYOUT_TEST_OWN_FUNDS_APPROVED:'true',PAYOUT_TEST_BUDGET_CENTS:'100',PAYOUT_TEST_MAX_FEE_CENTS:'0',PAYOUT_TEST_APPROVER_IDS:owner,PAYOUT_TEST_FUNDING_ACCOUNT:'APPROVED_TEST_FUNDS',PAYOUT_TEST_ACCOUNTING_POLICY_REFERENCE:'APPROVED_TEST_POLICY',STRIPE_SECRET_KEY:'sk_test_mock_only',STRIPE_PUBLISHABLE_KEY:'pk_test_mock_only',STRIPE_WEBHOOK_SECRET:'whsec_mock_only',JWT_SECRET:'guided_setup_isolated_secret_not_for_real_use_2026',NODE_ENV:'test',STAYCRAFT_TEST_NO_LISTEN:'1',ENABLE_SCHEDULED_MESSAGES:'false',ENABLE_CALENDAR_SYNC:'false'}
    const migrate=spawnSync(process.execPath,['server/migrate.js'],{env,encoding:'utf8'});assert.equal(migrate.status,0,migrate.stderr)
    Object.assign(process.env,env);db=(await import('./db.js')).pool
    await db.query("INSERT INTO users (id,full_name,email,role,is_active,email_verified_at) VALUES ($1,'GINOT ADMIN TEST',$2,'admin',true,now())",[owner,owner+'@example.invalid'])
    await db.query("INSERT INTO account_payout_methods (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country,is_default) VALUES ($1,'GINOT-IMMO SAS','test-only-encrypted-iban','test-only-encrypted-bic','2836','ABCD','FR',true)",[owner])
    let payoutCalls=0,payout
    const external={id:'ba_guided',object:'bank_account',status:'verified',currency:'eur',country:'FR',last4:'2836',fingerprint:'fp_guided_test',account_holder_name:'GINOT-IMMO SAS',bank_name:'TEST BANK'}
    const mock={accounts:{retrieve:async()=>({id:'acct_guided',payouts_enabled:true,company:{name:'GINOT-IMMO SAS'},external_accounts:{data:[external],has_more:false}}),retrieveExternalAccount:async()=>external},balance:{retrieve:async()=>({livemode:false,available:[{currency:'eur',amount:100}]})},transfers:{create:()=>{throw new Error('No Transfer allowed')}},payouts:{create:async(data,options)=>{payoutCalls++;assert.equal(data.amount,100);assert.equal(data.destination,external.id);assert.ok(!options.stripeAccount);payout={...data,id:'po_guided',livemode:false,status:'pending',balance_transaction:{fee:0}};return payout},retrieve:async()=>payout}}
    const server=await import('./index.js');stop=server.stopBackgroundTasksForTests;server.setStripeClientForTests(mock);server.setPayoutVerificationNotifierForTests(async()=>true)
    api=server.app.listen(0,'127.0.0.1');await new Promise(resolve=>api.once('listening',resolve))
    const token=jwt.sign({sub:owner},env.JWT_SECRET,{issuer:'foyaltoloman-api',expiresIn:'1h'})
    const request=(path,body)=>fetch('http://127.0.0.1:'+api.address().port+'/api/admin/payout-verification'+path,{method:body?'POST':'GET',headers:{'content-type':'application/json',authorization:'Bearer '+token},...(body?{body:JSON.stringify(body)}:{})})
    const setup=await (await request('/setup')).json();assert.deepEqual(setup.missing,[]);assert.equal(setup.choices.length,1)
    assert.ok(setup.choices[0].label.includes('2836'));assert.ok(!setup.choices[0].label.includes('acct_'))
    const selection=setup.choices[0].selection
    assert.equal((await request('/link-principal',{selection,reviewConfirmed:true,providerBankId:'ba_arbitrary'})).status,400)
    assert.equal((await request('/link-principal',{selection,reviewConfirmed:false})).status,400)
    assert.equal((await request('/link-principal',{selection,reviewConfirmed:true})).status,200)
    const permission=(await db.query('SELECT * FROM payout_verification_permissions WHERE superhost_id=$1',[owner])).rows[0]
    assert.equal(permission.provider_account_id,'acct_guided');assert.equal(permission.funding_account,env.PAYOUT_TEST_FUNDING_ACCOUNT)
    assert.ok(permission.bank_review_reference.startsWith('confirmed-bank-review:'));assert.equal(permission.approved_by,owner)
    assert.equal((await request('',{})).status,400)
    assert.equal((await request('',{confirmedAmountCents:100,confirmedFeeCents:0})).status,201)
    assert.equal((await request('',{confirmedAmountCents:100,confirmedFeeCents:0})).status,409)
    assert.equal(payoutCalls,1)
    payout={...payout,status:'paid'};assert.equal((await request('/reconcile',{})).status,200)
    assert.equal((await (await request('')).json()).bankVerified,false)
    assert.equal((await request('/confirm-receipt',{received:true,receivedOn:new Date().toISOString().slice(0,10)})).status,200)
    const complete=await (await request('')).json();assert.equal(complete.bankVerified,true);assert.ok(complete.test.receipt_confirmed_at);assert.equal(complete.amountCents,100)
    assert.equal(complete.test.authorized_fee_cents,0)
    await assert.rejects(db.query('UPDATE payout_verification_tests SET authorized_fee_cents=1 WHERE id=$1',[complete.test.id]),/authorized fee ceiling.*immutable/)
    assert.equal(payoutCalls,1)
  }finally{if(api)await new Promise(resolve=>api.close(resolve));if(stop)await stop();if(db)await db.end();await control.query('DROP DATABASE IF EXISTS "'+name+'"');await control.end()}
})
