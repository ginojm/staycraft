import {test} from 'node:test'
import assert from 'node:assert/strict'
import {allocateFinancialSnapshot,prorate,integer} from './financial-allocation.js'
import {financialArchive,csvEscape,renderMonthlyFinancialPdf} from './monthly-financial-documents.js'
import {reconcileFinancialPayment} from './financial-stripe-reconciliation.js'
export const config={model:'commission',contractReference:'CONTRACT-TEST-NOT-REGULATORY',cleaning:'company',linen:'host',addons:'company',hostCommissionVatRateBps:850,hostCommissionVatDebtor:'host',monthlyCommissionInvoice:true,payoutAfterCheckout:true,validated:true}
export const quote={input:{billingVat:{rateBps:850,addedToTotal:true,amountCents:1071}},totals:{grossLodgingCents:10000,discountsCents:0,cleaningCents:1000,linenCents:500,addonsCents:1000,serviceFeeCents:100,vatCents:1071,touristTaxCents:200,travelerTotalCents:13871,hostCommissionCents:1000}}
test('allocation reuses quote cents, excludes traveler commission and tax once, retains only company services',()=>{
 const a=allocateFinancialSnapshot({quote,configuration:config,ownerId:'owner',contractVersionId:'version'})
 assert.deepEqual(a.errors,[]);assert.equal(a.hostGrossCents,10500);assert.equal(a.hostCommissionVatCents,85);assert.equal(a.hostNetCents,9415);assert.equal(a.companyOwnCents,3100)
 assert.equal(a.vatByCategory.lodging+a.vatByCategory.cleaning+a.vatByCategory.linen+a.vatByCategory.addons+a.vatByCategory.travelerCommission,1071)
 const hostCleaning=allocateFinancialSnapshot({quote,configuration:{...config,cleaning:'host',addons:'host'},ownerId:'owner',contractVersionId:'v2'})
 assert.equal(hostCleaning.hostNetCents,11415);assert.equal(hostCleaning.deductions.cleaning,0)
})
test('commercial lease rent is not host commission; HT and TTC rent bases remain distinct',()=>{
 const lease={owner_id:'owner',contract_reference:config.contractReference,legal_validation_status:'validated',accounting_validation_status:'validated',variable_rent_bps:2500,rent_base:'lodging_excluding_vat'}
 const a=allocateFinancialSnapshot({quote,configuration:{...config,model:'commercial_lease'},lease,ownerId:'owner',contractVersionId:'v'})
 assert.equal(a.hostNetCents,2500);assert.equal(a.hostCommissionCents,0)
 assert.equal(allocateFinancialSnapshot({quote,configuration:{...config,model:'commercial_lease'},lease:{...lease,rent_base:'lodging_including_vat'},ownerId:'owner',contractVersionId:'v'}).hostNetCents,2713)
})
test('missing fiscal or contractual data fails closed without inventing a tax rate',()=>{
 const a=allocateFinancialSnapshot({quote,configuration:{...config,hostCommissionVatRateBps:null},ownerId:'owner',contractVersionId:'v'})
 assert.equal(a.hostNetCents,null);assert.ok(a.errors.length)
 const b=allocateFinancialSnapshot({quote,configuration:{...config,model:'commercial_lease'},ownerId:'owner',contractVersionId:'v'})
 assert.equal(b.hostNetCents,null);assert.ok(b.errors.length)
 assert.equal(prorate(100,1,3),33);assert.equal(prorate(-100,1,3),-33)
 for(const missing of [null,undefined,'',true])assert.throws(()=>integer(missing),/absent ou invalide/)
})
test('financial exports are paginated PDFs and safe CSV/ZIP documents, not invoices',()=>{
 assert.equal(csvEscape('=SUM(1,2)'),`"'=SUM(1,2)"`)
 const report={period:{start:'2026-01-01',end:'2026-01-31'},totals:{paid:0,unresolved:0},vatGroups:[],byOwner:[],byListing:[],rows:Array.from({length:20},(_,i)=>({reference:'REF'+i,guest:'G',listing:'L',owner:'O',issues:[],settlements:[]})),notices:[]}
 const pdf=renderMonthlyFinancialPdf(report);assert.equal(pdf.subarray(0,8).toString(),'%PDF-1.4');assert.ok(/\/Count [2-9]/.test(pdf.toString()));assert.ok(pdf.toString().includes('NE CONSTITUE PAS UNE FACTURE'))
 const zip=financialArchive([{name:'releve.pdf',data:pdf}]);assert.equal(zip.readUInt32LE(0),0x04034b50);assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50)
})
test('read-only Stripe reconciliation refuses live/test cross-environment evidence before any database write',async()=>{
 let writes=0
 const db={query:()=>{writes++;throw new Error('No write expected')}}
 const payment={provider_payment_id:'cs_test_cross',amount_cents:100}
 await assert.rejects(reconcileFinancialPayment(db,{checkout:{sessions:{retrieve:async()=>({livemode:true})}}},payment,'staging'),/Environnement Stripe/)
 await assert.rejects(reconcileFinancialPayment(db,{checkout:{sessions:{retrieve:async()=>({livemode:false})}}},payment,'production'),/Environnement Stripe/)
 assert.equal(writes,0)
})
