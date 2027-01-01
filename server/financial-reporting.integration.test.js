import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'
import {allocateFinancialSnapshot} from './financial-allocation.js'

test('monthly finance API isolates hosts, snapshots contracts, reconciles, emits immutable documents and preserves closed months',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const root=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await root.connect()
 const database='staycraft_finance_'+randomUUID().replaceAll('-','');let pool,api,stop
 try{
  await root.query('CREATE DATABASE "'+database+'"')
  const url=new URL(process.env.TEST_DATABASE_URL);url.pathname='/'+database
  const env={...process.env,DATABASE_URL:url.href,APP_ENV:'staging',STRIPE_MODE:'test',ENABLE_STRIPE_PAYMENTS:'true',ENABLE_PAYOUTS:'false',ENABLE_PAYOUT_TEST:'false',ENABLE_CALENDAR_SYNC:'false',ENABLE_SCHEDULED_MESSAGES:'false',STRIPE_SECRET_KEY:'sk_test_mock_only',STRIPE_PUBLISHABLE_KEY:'pk_test_mock_only',STRIPE_WEBHOOK_SECRET:'whsec_mock_only',JWT_SECRET:'finance_test_only_isolated_random_secret_20261231',NODE_ENV:'test',STAYCRAFT_TEST_NO_LISTEN:'1'}
  const migrated=spawnSync(process.execPath,['server/migrate.js'],{env,encoding:'utf8'});assert.equal(migrated.status,0,migrated.stderr)
  Object.assign(process.env,env);pool=(await import('./db.js')).pool
  const server=await import('./index.js');stop=server.stopBackgroundTasksForTests
  api=server.app.listen(0,'127.0.0.1');await new Promise(r=>api.once('listening',r))
  const admin=randomUUID(),host=randomUUID(),other=randomUUID(),guest=randomUUID(),inactive=randomUUID()
  for(const [id,role] of [[admin,'admin'],[host,'host'],[other,'host'],[guest,'user'],[inactive,'host']])await pool.query('INSERT INTO users(id,full_name,email,role,is_active,email_verified_at,address) VALUES($1,$2,$3,$4,$5,now(),$6)',[id,'FINANCE TEST '+role+' '+id.slice(0,4),id+'@example.invalid',role,id!==inactive,'TEST ADDRESS - NOT REAL'])
  const token=id=>jwt.sign({sub:id},env.JWT_SECRET,{issuer:'foyaltoloman-api',expiresIn:'1h'})
  const request=(path,id=admin,body,method)=>fetch('http://127.0.0.1:'+api.address().port+'/api/finance'+path,{method:method||(body?'POST':'GET'),headers:{'content-type':'application/json',authorization:'Bearer '+token(id)},...(body?{body:JSON.stringify(body)}:{})})
  const configuration={model:'commission',contractReference:'EXPLICIT TEST CONTRACT',cleaning:'company',linen:'host',addons:'company',hostCommissionVatRateBps:850,hostCommissionVatDebtor:'host',monthlyCommissionInvoice:true,payoutAfterCheckout:true,validated:true}
  const quote={input:{billingVat:{rateBps:850,addedToTotal:true,amountCents:1071}},totals:{grossLodgingCents:10000,discountsCents:0,cleaningCents:1000,linenCents:500,addonsCents:1000,serviceFeeCents:100,vatCents:1071,touristTaxCents:200,travelerTotalCents:13871,hostCommissionCents:1000,hostNetCents:10500}}
  const listingIds=[],reservationIds=[],paymentIds=[]
  for(let i=0;i<4;i++){
   const listingId=randomUUID(),owner=i<2?host:other,rid=randomUUID();listingIds.push(listingId);reservationIds.push(rid)
   await pool.query("INSERT INTO listings(id,host_id,title,description,city,category,price_per_night,cover_image_url,status) VALUES($1,$2,$3,'Isolated test only','Fort-de-France','Appartement',100,'https://example.invalid/test.png','published')",[listingId,owner,'FINANCE TEST LODGE '+i])
   const version=(await pool.query("INSERT INTO financial_contract_versions(listing_id,owner_id,effective_from,configuration,created_by) VALUES($1,$2,'2025-01-01',$3,$4) RETURNING id",[listingId,owner,configuration,admin])).rows[0].id
   await pool.query("INSERT INTO reservations(id,listing_id,guest_id,check_in,check_out,guests,price_per_night,total_amount,status) VALUES($1,$2,$3,'2026-01-10','2026-01-11',1,100,138.71,'completed')",[rid,listingId,guest])
   const snapQuote={...quote,currency:'EUR',nightlyBreakdown:[],taxRuleId:null,input:{...quote.input,financialOwnerId:owner,financialAllocation:allocateFinancialSnapshot({quote,configuration,ownerId:owner,contractVersionId:version})}}
   await (await import('./pricing-engine.js')).persistPricingSnapshot(pool,rid,snapQuote)
   if(i===3)continue // no payment: an imported/completed booking is not a receipt
   const amount=i===2?5000:13871,providerId='cs_test_finance_'+i
   paymentIds.push((await pool.query("INSERT INTO payment_transactions(reservation_id,amount,currency,provider,provider_payment_id,idempotency_key,status,created_at,confirmed_at,confirmation_source) VALUES($1,$2::numeric/100,'EUR','stripe',$3,$3,'paid','2026-01-15T12:00Z','2026-01-15T12:00Z','stripe_charge') RETURNING id",[rid,amount,providerId])).rows[0].id)
   await pool.query("INSERT INTO financial_provider_observations(provider_id,kind,reservation_id,evidence) VALUES($1,'charge',$2,$3)",[providerId,rid,{feeCents:0,method:'card',environment:'staging'}])
  }
  await pool.query("INSERT INTO billing_legal_entity_versions(version_no,legal_name,trading_name,legal_form,registration_number,address_line,postal_code,city,vat_number,valid_from) VALUES(1,'GINOT-IMMO SAS','FoyalStays','SAS','TEST-ONLY','TEST ADDRESS','97200','TEST CITY','TEST-VAT','2025-01-01')")
  for(const id of [guest,inactive])assert.equal((await request('/overview?month=2026-01',id)).status,403)
  let response=await request('/overview?month=2026-01');assert.equal(response.status,200,await response.clone().text());let global=await response.json();assert.equal(global.rows.length,3);assert.equal(global.totals.paid,32742)
  const own=await (await request('/overview?month=2026-01',host)).json();assert.equal(own.rows.length,2);assert.equal(own.totals.hostNet,18830);assert.equal(own.rows[0].settled,0);assert.equal(own.balance,null)
  assert.equal((await request('/overview?month=2026-01&ownerId='+other,host)).status,403)
  assert.equal((await request('/reservations/'+reservationIds[2]+'?month=2026-01',host)).status,404)
  const partial=global.rows.find(r=>r.id===reservationIds[2]);assert.equal(partial.paymentStatus,'partial');assert.equal(partial.hostNet,null);assert.equal(partial.payoutStatus,'review_required')
  assert.equal((await (await request('/overview?month=2026-01&listingId='+listingIds[0],host)).json()).rows.length,1)
  assert.equal((await (await request('/overview?month=2026-01&search=NONEXISTENT',host)).json()).pagination.total,0)
  assert.equal((await request('/close',host,{month:'2026-01',confirmed:true})).status,403)
  const contract=await request('/contracts',admin,{listingId:listingIds[0],effectiveFrom:new Date().toISOString(),configuration:{...configuration,cleaning:'host'}});assert.equal(contract.status,201,await contract.clone().text())
  const futureQuote=await (await import('./pricing-engine.js')).calculatePricingQuote(pool,{listingId:listingIds[0],checkIn:'2027-01-10',checkOut:'2027-01-11',guests:1,taxableGuests:1,requestedAddons:[]})
  assert.equal(futureQuote.input.financialAllocation.configuration.cleaning,'host')
  assert.equal((await (await request('/overview?month=2026-01',host)).json()).totals.hostNet,18830)
  await assert.rejects(pool.query("UPDATE reservation_financial_allocations SET snapshot='{}' WHERE reservation_id=$1",[reservationIds[0]]),/immutable/)
  let providerWrites=0
  const mock={checkout:{sessions:{retrieve:async id=>({livemode:false,payment_status:'paid',payment_intent:{latest_charge:{id:'ch_'+id,paid:true,captured:true,livemode:false,currency:'eur',amount_captured:13871,amount_refunded:0,created:1768478400,disputed:false,payment_method_details:{type:'card'},balance_transaction:{id:'txn_'+id,amount:13871,fee:300,net:13571,currency:'eur',available_on:1768564800,created:1768478400}}}})}},refunds:{list:async()=>({data:[],has_more:false})},balance:{retrieve:async()=>({livemode:false,available:[{currency:'eur',amount:10000}],pending:[{currency:'eur',amount:2000}]})},payouts:{list:async()=>({data:[],has_more:false}),create:()=>{providerWrites++;throw new Error('Forbidden write')}},transfers:{create:()=>{providerWrites++;throw new Error('Forbidden write')}}}
  server.setStripeClientForTests(mock)
  const reconciled=await request('/reconcile',admin,{month:'2026-01'});assert.equal(reconciled.status,200,await reconciled.clone().text());assert.equal((await reconciled.json()).reconciled,2)
  global=await (await request('/overview?month=2026-01')).json();assert.equal(global.balance.availableCents,10000);assert.equal(global.totals.stripeFees,600)
  const preview=await request('/preview.pdf?month=2026-01',host);assert.equal(preview.status,200);assert.equal(preview.headers.get('content-type'),'application/pdf');assert.equal(Buffer.from(await preview.arrayBuffer()).subarray(0,8).toString(),'%PDF-1.4')
  const csv=await (await request('/export.csv?month=2026-01',host)).text();assert.ok(csv.includes('FINANCE TEST LODGE 0'));assert.ok(!csv.includes('FINANCE TEST LODGE 2'))
  const bodies=await Promise.all([request('/documents',host,{month:'2026-01',type:'statement',confirmed:true}),request('/documents',host,{month:'2026-01',type:'statement',confirmed:true})])
  const issued=await Promise.all(bodies.map(async r=>{assert.ok([200,201].includes(r.status),await r.clone().text());return r.json()}));assert.equal(issued[0].id,issued[1].id)
  assert.equal((await request('/documents/'+issued[0].id+'/pdf',other)).status,404)
  const firstPdf=Buffer.from(await (await request('/documents/'+issued[0].id+'/pdf',host)).arrayBuffer())
  const secondPdf=Buffer.from(await (await request('/documents/'+issued[0].id+'/pdf',host)).arrayBuffer())
  assert.ok(firstPdf.equals(secondPdf))
  assert.equal((await pool.query('SELECT renderer_version FROM financial_document_renderings WHERE document_id=$1',[issued[0].id])).rows[0].renderer_version,1)
  await assert.rejects(pool.query('DELETE FROM financial_document_renderings WHERE document_id=$1',[issued[0].id]),/immutable/)
  const archive=await request('/documents/'+issued[0].id+'/archive',host);assert.equal(archive.status,200);assert.equal(Buffer.from(await archive.arrayBuffer()).readUInt32LE(0),0x04034b50)
  const beforeSeq=Number((await pool.query('SELECT next_value FROM billing_invoice_sequences')).rows[0].next_value)
  const invoiceResponse=await request('/documents',admin,{month:'2026-01',ownerId:host,type:'invoice',confirmed:true});assert.equal(invoiceResponse.status,201,await invoiceResponse.clone().text());const invoice=await invoiceResponse.json()
  assert.equal((await request('/documents',admin,{month:'2026-01',ownerId:host,type:'invoice',confirmed:true})).status,200)
  assert.equal(Number((await pool.query('SELECT next_value FROM billing_invoice_sequences')).rows[0].next_value),beforeSeq+1)
  assert.equal((await request('/documents',host,{month:'2026-01',type:'invoice',confirmed:true})).status,403)
  assert.equal((await request('/close',admin,{month:'2026-01',confirmed:true})).status,409)
  await pool.query("INSERT INTO payment_transactions(reservation_id,amount,currency,provider,provider_payment_id,idempotency_key,status,created_at,confirmed_at,confirmation_source) VALUES($1,88.71,'EUR','stripe','cs_test_installment','cs_test_installment','paid','2026-02-01T02:00Z','2026-02-01T02:00Z','stripe_charge')",[reservationIds[2]])
  await pool.query("INSERT INTO financial_provider_observations(provider_id,kind,reservation_id,evidence) VALUES('cs_test_installment','charge',$1,$2)",[reservationIds[2],{feeCents:0,method:'card'}])
  assert.equal((await (await request('/overview?month=2026-02',other)).json()).totals.paid,0)
  const payoutId=(await pool.query("INSERT INTO payouts(listing_id,created_by,paid_on,amount,reference) VALUES($1,$2,'2026-01-20',10,'TEST BANK PAYOUT') RETURNING id",[listingIds[0],admin])).rows[0].id
  const proof={payoutId,reservationId:reservationIds[0],amountCents:1000,bankReference:'TEST RECEIVED OWNER 001',receivedOn:'2026-01-20',confirmed:true}
  assert.equal((await request('/settlements/confirm',host,proof)).status,403)
  assert.equal((await request('/settlements/confirm',admin,{...proof,amountCents:99999})).status,409)
  assert.equal((await request('/settlements/confirm',admin,proof)).status,200)
  assert.equal((await request('/settlements/confirm',admin,proof)).status,200)
  assert.equal((await (await request('/overview?month=2026-01',host)).json()).totals.settled,1000)
  const taxProof={month:'2026-01',amountCents:100,bankReference:'TEST TAX RECEIPT 001',paidOn:'2026-01-29',confirmed:true}
  assert.equal((await request('/tax-remittances',host,taxProof)).status,403)
  assert.equal((await request('/tax-remittances',admin,taxProof)).status,200)
  await pool.query("INSERT INTO financial_provider_observations(provider_id,kind,evidence) VALUES('po_test_finance','payout',$1)",[{amountCents:2000,status:'paid',effectiveAt:'2026-01-18T12:00:00Z',environment:'staging'}])
  assert.equal((await request('/bank-receipts',admin,{payoutReference:'po_test_finance',bankReference:'TEST COMPANY BANK RECEIPT',receivedOn:'2026-01-20',confirmed:true})).status,200)
  const bankReport=await (await request('/overview?month=2026-01')).json();assert.equal(bankReport.bankReceived,2000);assert.equal(bankReport.touristTaxRemitted,100)
  const closed=await request('/close',admin,{month:'2026-01',confirmed:true});assert.equal(closed.status,200,await closed.clone().text())
  const snapshot=(await pool.query("SELECT snapshot FROM financial_period_closures WHERE period='2026-01'")).rows[0].snapshot
  await assert.rejects(pool.query("DELETE FROM financial_period_closures WHERE period='2026-01'"),/immutable/)
  await assert.rejects(pool.query("UPDATE financial_monthly_documents SET snapshot='{}' WHERE id=$1",[issued[0].id]),/immutable/)
  await pool.query("INSERT INTO payment_refunds(payment_id,amount,provider_refund_id,status,created_at) VALUES($1,138.71,'re_late_finance','succeeded','2026-03-01T12:00Z')",[paymentIds[0]])
  await pool.query("INSERT INTO financial_provider_observations(provider_id,kind,reservation_id,evidence) VALUES('re_late_finance','refund',$1,$2)",[reservationIds[0],{effectiveAt:'2026-03-01T12:00:00Z'}])
  const march=await (await request('/overview?month=2026-03',host)).json();assert.equal(march.totals.refunds,13871);assert.equal(march.totals.netCollected,-13871)
  const partialRefund=(await pool.query("INSERT INTO payment_refunds(payment_id,amount,provider_refund_id,status,created_at) VALUES($1,10,'re_partial_finance','succeeded','2026-03-02T12:00Z') RETURNING id",[paymentIds[1]])).rows[0].id
  await pool.query("INSERT INTO financial_provider_observations(provider_id,kind,reservation_id,evidence) VALUES('re_partial_finance','refund',$1,$2)",[reservationIds[1],{effectiveAt:'2026-03-02T12:00:00Z',feeCents:0}])
  const creditId=(await pool.query("INSERT INTO billing_invoices(invoice_number,invoice_type,status,reservation_id,issuer_snapshot,customer_snapshot,total_cents,subtotal_excl_vat_cents,vat_cents,tourist_tax_cents,issued_at) VALUES('TEST-CREDIT-FINANCE','credit','issued',$1,'{}','{}',1000,1000,0,0,now()) RETURNING id",[reservationIds[1]])).rows[0].id
  const allocation={refundId:partialRefund,creditInvoiceId:creditId,hostDeductionCents:1000,companyHtCents:0,vatCents:0,touristTaxCents:0,confirmed:true}
  assert.equal((await request('/refunds/allocate',host,allocation)).status,403)
  assert.equal((await request('/refunds/allocate',admin,{...allocation,hostDeductionCents:999})).status,400)
  assert.equal((await request('/refunds/allocate',admin,allocation)).status,200)
  assert.equal((await request('/refunds/allocate',admin,allocation)).status,200)
  const allocatedMarch=await (await request('/overview?month=2026-03',host)).json();assert.equal(allocatedMarch.rows.find(r=>r.id===reservationIds[1]).hostNet,8415)
  await assert.rejects(pool.query('DELETE FROM financial_refund_allocations WHERE refund_id=$1',[partialRefund]),/immutable/)
  const repeatedCreditRefund=(await pool.query("INSERT INTO payment_refunds(payment_id,amount,provider_refund_id,status,created_at) VALUES($1,10,'re_reuse_credit_finance','succeeded','2026-03-03T12:00Z') RETURNING id",[paymentIds[1]])).rows[0].id
  assert.equal((await request('/refunds/allocate',admin,{...allocation,refundId:repeatedCreditRefund})).status,409)
  assert.deepEqual((await pool.query("SELECT snapshot FROM financial_period_closures WHERE period='2026-01'")).rows[0].snapshot,snapshot)
  const frozenView=await (await request('/overview?month=2026-01',host)).json();assert.equal(frozenView.totals.hostNet,18830);assert.deepEqual(frozenView.bankReceipts,[]);assert.deepEqual(frozenView.taxRemittances,[]);assert.equal(frozenView.balance,null);assert.equal(frozenView.capabilities.canClose,false)
  const frozen=(await pool.query('SELECT snapshot FROM financial_monthly_documents WHERE id=$1',[issued[0].id])).rows[0].snapshot;assert.equal(frozen.totals.refunds,0)
  assert.equal((await request('/documents/'+invoice.id+'/pdf',host)).status,200)
  // Changing a listing's current owner cannot transfer historical financial rights.
  await pool.query('UPDATE listings SET host_id=$2 WHERE id=$1',[listingIds[0],other])
  const originalOwner=await (await request('/overview?month=2026-01',host)).json();assert.ok(originalOwner.rows.some(r=>r.id===reservationIds[0]))
  const newOwner=await (await request('/overview?month=2026-01',other)).json();assert.ok(!newOwner.rows.some(r=>r.id===reservationIds[0]));assert.ok(!newOwner.payoutRecords.some(p=>p.reference==='TEST BANK PAYOUT'))
  const legacy=randomUUID()
  await pool.query("INSERT INTO reservations(id,listing_id,guest_id,check_in,check_out,guests,price_per_night,total_amount,status) VALUES($1,$2,$3,'2025-12-10','2025-12-11',1,100,138.71,'completed')",[legacy,listingIds[0],guest])
  const pricing=await import('./pricing-engine.js')
  await pricing.persistPricingSnapshot(pool,legacy,{...quote,currency:'EUR',nightlyBreakdown:[],taxRuleId:null})
  await pricing.persistPricingSnapshot(pool,legacy,futureQuote)
  assert.equal((await pool.query('SELECT 1 FROM reservation_financial_allocations WHERE reservation_id=$1',[legacy])).rowCount,0)
  await pool.query("INSERT INTO payment_transactions(reservation_id,amount,currency,provider,provider_payment_id,idempotency_key,status,created_at) VALUES($1,138.71,'EUR','stripe','cs_legacy_unknown','cs_legacy_unknown','paid','2025-12-15T12:00Z')",[legacy])
  const legacyAdmin=await (await request('/overview?month=2025-12')).json();assert.equal(legacyAdmin.rows.length,1);assert.equal(legacyAdmin.rows[0].ownerId,null);assert.equal(legacyAdmin.rows[0].hostNet,null)
  for(const id of [host,other])assert.equal((await (await request('/overview?month=2025-12',id)).json()).rows.length,0)
  assert.equal(providerWrites,0)
 }finally{if(api)await new Promise(r=>api.close(r));if(stop)await stop();if(pool)await pool.end();await root.query('DROP DATABASE IF EXISTS "'+database+'"');await root.end()}
})
