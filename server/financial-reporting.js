import { z } from 'zod'
import { currentFinancialMonth, integer, sum, prorate } from './financial-allocation.js'

const civil=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>!Number.isNaN(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v)
export const reportQuery=z.object({month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).default(currentFinancialMonth),start:civil.optional(),end:civil.optional(),ownerId:z.string().uuid().optional(),listingId:z.string().uuid().optional(),paymentStatus:z.enum(['paid','partial','refunded','partially_refunded']).optional(),payoutStatus:z.enum(['paid','partial','due','not_eligible','review_required']).optional(),channel:z.enum(['platform','stripe','manual']).optional(),method:z.string().max(40).optional(),search:z.string().max(150).default(''),sort:z.enum(['paidOn','bookedAt','checkIn','checkOut','reference','listing','guest','owner','nights','lodging','cleaning','linen','addons','travelerCommission','hostCommission','hostCommissionVat','vat','touristTax','paid','stripeFee','refunded','companyOwn','hostGross','hostNet','settled','remaining','paymentStatus','payoutStatus']).default('paidOn'),direction:z.enum(['asc','desc']).default('desc'),page:z.coerce.number().int().min(1).default(1),pageSize:z.coerce.number().int().min(5).max(100).default(20)}).strict()
export function periodBounds(query){
 const start=query.start||`${query.month}-01`
 const d=new Date(`${query.month}-01T12:00:00Z`);d.setUTCMonth(d.getUTCMonth()+1);d.setUTCDate(0)
 const end=query.end||d.toISOString().slice(0,10)
 if(start>end||new Date(end)-new Date(start)>366*86400000)throw Object.assign(new Error('Période invalide : 366 jours maximum.'),{status:400})
 return {start,end}
}
const add=(a,b)=>integer(a+integer(b))
const numericSum=(rows,key)=>sum(rows.map(r=>r[key]??0))
export function projectClosedFinancialReport(snapshot,actor,query,closure,current){
 const owner=actor.role==='admin'?query.ownerId||null:actor.id
 const search=query.search.toLocaleLowerCase('fr-FR')
 const rows=snapshot.rows.filter(r=>(!owner||r.ownerId===owner)&&(!query.listingId||r.listingId===query.listingId)&&(!query.paymentStatus||r.paymentStatus===query.paymentStatus)&&(!query.payoutStatus||r.payoutStatus===query.payoutStatus)&&(!query.method||r.method===query.method)&&(!query.channel||query.channel==='platform'||query.channel===r.channel)&&(!search||[r.reference,r.guest,r.owner,r.listing].join(' ').toLocaleLowerCase('fr-FR').includes(search)))
 const totals={...snapshot.totals}
 const map={paid:'periodPaid',refunds:'periodRefund',netCollected:'netCollected',companyOwn:'periodCompanyOwn',hostNet:'hostNet',settled:'periodSettled',remaining:'remaining',notEligible:'notEligible',vat:'periodVat',touristTax:'periodTouristTax',stripeFees:'stripeFee',adjustments:'periodAdjustment',travelerCommission:'periodTravelerCommission',hostCommission:'periodHostCommission',cleaningRetained:'periodCleaningRetained',linenRetained:'periodLinenRetained',addonsRetained:'periodAddonsRetained'}
 for(const [key,column] of Object.entries(map))totals[key]=rows.some(r=>r[column]===null)?null:numericSum(rows,column)
 totals.reservations=rows.filter(r=>r.periodPaid>0).length;totals.unresolved=rows.filter(r=>r.issues.length).length;totals.partialPayments=sum(rows.filter(r=>r.paymentStatus==='partial').map(r=>r.periodPaid))
 const group=key=>Object.values(rows.reduce((acc,r)=>{const id=key==='owner'?r.ownerId:r.listingId;acc[id]||={id,name:r[key],paid:0,hostNet:0,settled:0,remaining:0,companyOwn:0};for(const [target,source] of Object.entries({paid:'periodPaid',hostNet:'hostNet',settled:'periodSettled',remaining:'remaining',companyOwn:'periodCompanyOwn'}))acc[id][target]=r[source]===null||acc[id][target]===null?null:add(acc[id][target],r[source]??0);return acc},{}))
 const vatGroups=Object.values(rows.reduce((acc,r)=>{if(r.vatRateBps===null)return acc;acc[r.vatRateBps]||={rateBps:r.vatRateBps,amount:0};acc[r.vatRateBps].amount=add(acc[r.vatRateBps].amount,r.periodVat??0);return acc},{}))
 const global=actor.role==='admin'&&!owner&&!query.listingId
 rows.sort((a,b)=>(query.direction==='asc'?1:-1)*(typeof a[query.sort]==='number'?a[query.sort]-b[query.sort]:String(a[query.sort]??'').localeCompare(String(b[query.sort]??''),'fr'))||a.id.localeCompare(b.id))
 return {...snapshot,role:actor.role,rows,totals,byOwner:group('owner'),byListing:group('listing'),vatGroups,hosts:actor.role==='admin'?snapshot.hosts:[],listings:snapshot.listings.filter(l=>rows.some(r=>r.listingId===l.id)),balance:global?snapshot.balance:null,bankReceived:global?snapshot.bankReceived:null,bankReceipts:global?snapshot.bankReceipts:[],taxRemittances:global?snapshot.taxRemittances:[],touristTaxRemitted:global?snapshot.touristTaxRemitted:null,touristTaxDue:global?snapshot.touristTaxDue:null,payoutRecords:snapshot.payoutRecords.filter(p=>rows.some(r=>r.listingId===p.listing_id)),stripePayouts:global?snapshot.stripePayouts:[],serviceOrders:[],trend:current.trend,capabilities:{canClose:actor.role==='admin',canInvoice:actor.role==='admin',canExecutePayout:false},
 issues:rows.flatMap(r=>r.issues.map(message=>({reservationId:r.id,message}))),closure:{period:closure.period,closedAt:closure.closed_at,notice:'État figé à la clôture. Les événements ultérieurs figurent dans leur période effective et nécessitent une pièce rectificative.',lateDelta:{paid:current.totals.paid-totals.paid,refunds:current.totals.refunds-totals.refunds}},pagination:{page:query.page,pageSize:query.pageSize,total:rows.length}}
}
export async function buildFinancialReport(client,actor,query,{all=false}={}){
 const {start,end}=periodBounds(query),admin=actor.role==='admin'
 const owner=admin?(query.ownerId||null):actor.id
 const data=await client.query(`SELECT r.id,r.listing_id,r.guest_id,r.created_at AS booked_at,r.status AS reservation_status,
 to_char(r.check_in,'YYYY-MM-DD') AS check_in,to_char(r.check_out,'YYYY-MM-DD') AS check_out,(r.check_out-r.check_in)::int AS nights,
 (r.total_amount*100)::bigint AS expected_cents,l.title AS listing_title,
 COALESCE(a.owner_id, NULLIF(s.input->>'financialOwnerId','')::uuid) AS owner_id,
 COALESCE(h.full_name,'Hôte historique à identifier') AS owner_name,g.full_name AS guest_name,a.snapshot AS allocation,s.input AS pricing_input,s.traveler_total_cents,
 s.gross_lodging_cents,s.discounts_cents,s.cleaning_cents,s.linen_cents,s.addons_cents,s.service_fee_cents,s.tourist_tax_cents,s.host_commission_cents,
 p.payments,f.refunds,COALESCE(t.entries,'[]') AS entries,COALESCE(v.settlements,'[]') AS settlements,
 COALESCE(i.invoices,'[]') AS invoices
 FROM reservations r JOIN listings l ON l.id=r.listing_id JOIN users g ON g.id=r.guest_id
 LEFT JOIN reservation_pricing_snapshots s ON s.reservation_id=r.id LEFT JOIN reservation_financial_allocations a ON a.reservation_id=r.id
 LEFT JOIN users h ON h.id=COALESCE(a.owner_id,NULLIF(s.input->>'financialOwnerId','')::uuid)
 JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('id',p.id,'amount',(p.amount*100)::bigint,'currency',p.currency,'provider',p.provider,'providerId',p.provider_payment_id,'date',COALESCE(p.confirmed_at,p.created_at),'source',p.confirmation_source,'evidence',o.evidence) ORDER BY COALESCE(p.confirmed_at,p.created_at),p.id) AS payments FROM payment_transactions p LEFT JOIN financial_provider_observations o ON o.provider_id=p.provider_payment_id AND o.kind='charge' WHERE p.reservation_id=r.id AND p.status IN('paid','refunded','partially_refunded')) p ON p.payments IS NOT NULL
 LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('id',f.id,'amount',(f.amount*100)::bigint,'date',COALESCE(o.evidence->>'effectiveAt',f.created_at::text),'providerId',f.provider_refund_id,'confirmed',o.provider_id IS NOT NULL,'feeCents',o.evidence->'feeCents','allocation',to_jsonb(rf))) AS refunds FROM payment_refunds f JOIN payment_transactions p ON p.id=f.payment_id LEFT JOIN financial_provider_observations o ON o.provider_id=f.provider_refund_id AND o.kind='refund' LEFT JOIN financial_refund_allocations rf ON rf.refund_id=f.id WHERE p.reservation_id=r.id AND f.status='succeeded') f ON true
 LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('kind',kind,'amount',amount_cents,'date',occurred_at,'metadata',metadata)) AS entries FROM financial_transactions WHERE reservation_id=r.id AND status='posted' AND kind IN('stripe_fee','adjustment')) t ON true
 LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('id',v.id,'amount',v.amount_cents,'date',to_char(v.received_on,'YYYY-MM-DD'),'reference',v.bank_reference)) AS settlements FROM financial_payout_reconciliations v WHERE reservation_id=r.id) v ON true
 LEFT JOIN LATERAL(SELECT jsonb_agg(jsonb_build_object('id',id,'number',invoice_number,'type',invoice_type,'total',total_cents)) AS invoices FROM billing_invoices WHERE reservation_id=r.id AND status='issued') i ON true
 WHERE ($1::uuid IS NULL OR COALESCE(a.owner_id,NULLIF(s.input->>'financialOwnerId','')::uuid)=$1)
 AND ($2::uuid IS NULL OR l.id=$2)
 AND (EXISTS(SELECT 1 FROM payment_transactions p WHERE p.reservation_id=r.id AND p.status IN('paid','refunded','partially_refunded') AND (COALESCE(p.confirmed_at,p.created_at) AT TIME ZONE 'America/Martinique')::date BETWEEN $3::date AND $4::date)
 OR EXISTS(SELECT 1 FROM payment_refunds f JOIN payment_transactions p ON p.id=f.payment_id LEFT JOIN financial_provider_observations o ON o.provider_id=f.provider_refund_id AND o.kind='refund' WHERE p.reservation_id=r.id AND f.status='succeeded' AND (COALESCE((o.evidence->>'effectiveAt')::timestamptz,f.created_at) AT TIME ZONE 'America/Martinique')::date BETWEEN $3::date AND $4::date)
 OR EXISTS(SELECT 1 FROM financial_payout_reconciliations v WHERE v.reservation_id=r.id AND received_on BETWEEN $3::date AND $4::date)
 OR EXISTS(SELECT 1 FROM financial_transactions t WHERE t.reservation_id=r.id AND kind='adjustment' AND status='posted' AND (occurred_at AT TIME ZONE 'America/Martinique')::date BETWEEN $3::date AND $4::date))`,[owner,query.listingId||null,start,end])
 const localDate=d=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Martinique'}).format(new Date(d))
 const within=d=>{const day=String(d).length===10?d:localDate(d);return day>=start&&day<=end}
 const rows=data.rows.map(r=>{
  const issues=[],payments=r.payments,refunds=r.refunds||[],a=r.allocation
  if(!a)issues.push('Répartition contractuelle non figée : attribution hôte à vérifier.')
  issues.push(...(a?.errors||[]))
  if(payments.some(p=>!['stripe_charge','bank_receipt'].includes(p.source)))issues.push('Date d’encaissement non certifiée : date technique utilisée pour recherche, rapprochement requis.')
  if(payments.some(p=>p.currency!=='EUR'))issues.push('Devise hors EUR : conversion non autorisée.')
  if(refunds.some(f=>!f.confirmed))issues.push('Date effective du remboursement à rapprocher.')
  const paid=sum(payments.map(p=>integer(p.amount))),refunded=sum(refunds.map(f=>integer(f.amount))),expected=integer(a?.travelerTotalCents??r.traveler_total_cents??r.expected_cents)
  const periodPaid=sum(payments.filter(p=>within(p.date)).map(p=>integer(p.amount))),periodRefund=sum(refunds.filter(f=>within(f.date)).map(f=>integer(f.amount)))
  if(paid>expected||refunded>paid)issues.push('Encaissement/remboursement supérieur au montant attendu.')
  const unresolvedDispute=payments.some(p=>p.evidence?.disputed)
  if(unresolvedDispute)issues.push('Litige Stripe : vérification manuelle et versement suspendu.')
  const periodAdjustment=sum(r.entries.filter(e=>e.kind==='adjustment'&&within(e.date)).map(e=>integer(e.amount)))
  const adjustment=0
  if(r.entries.some(e=>e.kind==='adjustment'))issues.push('Ajustement contractuel à contrôler avant clôture : aucune imputation automatique au net hôte.')
  const fullyPaid=paid>=expected
  if(!fullyPaid||(periodPaid>0&&periodPaid!==expected))issues.push('Encaissement fractionné : ventilation d’acompte non documentée, attribution et fiscalité suspendues.')
  // Partial payments and unallocated refunds cannot create an automatic entitlement.
  // A full refund removes the whole entitlement. Partial refunds remain explicit review.
  const refundsAllocated=refunds.every(f=>f.allocation)
  if(refunded>0&&!refundsAllocated)issues.push('Remboursement : ventilation contractuelle et pièce rectificative à valider, net hôte suspendu.')
  const attributionReady=!!a&&!issues.length
  const fullRefund=refunded===paid
  const hostNet=attributionReady?a.hostNetCents-sum(refunds.map(f=>integer(f.allocation?.host_deduction_cents||0))):null
  const hostDue=hostNet===null?null:fullyPaid?hostNet+adjustment:null
  const settled=sum(r.settlements.map(p=>integer(p.amount))),periodSettled=sum(r.settlements.filter(p=>within(p.date)).map(p=>integer(p.amount)))
  const eligible=hostDue!==null&&r.check_out<=localDate(new Date())&&r.reservation_status!=='cancelled'
  if(hostDue!==null&&settled>hostDue)issues.push('Versements confirmés supérieurs au net attribuable.')
  let payoutStatus=issues.length?'review_required':!eligible?'not_eligible':settled>=hostDue?'paid':settled?'partial':'due'
  const fees=[...payments.filter(p=>within(p.date)).map(p=>p.evidence?.feeCents),...refunds.filter(f=>within(f.date)).map(f=>f.feeCents)]
  const feeKnown=fees.every(Number.isSafeInteger)
  if(!feeKnown&&periodPaid)issues.push('Frais prestataire non rapprochés.')
  if(issues.length)payoutStatus='review_required'
  const realized=attributionReady?value=>prorate(value,periodPaid,expected):()=>null
  const periodRefundField=key=>sum(refunds.filter(f=>within(f.date)).map(f=>integer(f.allocation?.[key]||0)))
  const paymentStatus=fullRefund?'refunded':refunded?'partially_refunded':fullyPaid?'paid':'partial'
  return {id:r.id,reference:r.id,ownerId:r.owner_id,owner:r.owner_name,guest:r.guest_name,listingId:r.listing_id,listing:r.listing_title,bookedAt:r.booked_at,checkIn:r.check_in,checkOut:r.check_out,nights:r.nights,paidOn:payments[0].date,paymentStatus,payoutStatus,
   channel:payments.every(p=>p.provider==='stripe')?'stripe':'manual',method:payments[0].evidence?.method||payments[0].provider,
   lodging:a?.parts?.lodging??(r.gross_lodging_cents==null?null:integer(r.gross_lodging_cents)-integer(r.discounts_cents)),cleaning:a?.parts?.cleaning??r.cleaning_cents,linen:a?.parts?.linen??r.linen_cents,addons:a?.parts?.addons??r.addons_cents,travelerCommission:a?.parts?.travelerCommission??r.service_fee_cents,hostCommission:a?.hostCommissionCents??r.host_commission_cents,hostCommissionVat:a?.hostCommissionVatCents??null,
   vat:a?.vatCents??r.pricing_input?.billingVat?.amountCents??null,touristTax:r.tourist_tax_cents,paid,refunded,periodPaid,periodRefund,periodAdjustment,netCollected:periodPaid-periodRefund,
   stripeFee:feeKnown?sum(fees):null,companyOwn:attributionReady?a.companyOwnCents-sum(refunds.map(f=>integer(f.allocation?.company_ht_cents||0))):null,periodCompanyOwn:a?.companyOwnCents!=null&&attributionReady?realized(a.companyOwnCents)-periodRefundField('company_ht_cents'):null,hostGross:a?.hostGrossCents??null,hostNet:hostDue,settled,periodSettled,remaining:hostDue===null?null:Math.max(0,hostDue-settled),notEligible:!eligible?(a?.hostNetCents??null):0,
   periodVat:a&&attributionReady?realized(a.vatCents)-periodRefundField('vat_cents'):null,periodTouristTax:attributionReady?realized(integer(r.tourist_tax_cents||0))-periodRefundField('tourist_tax_cents'):null,periodHostNet:a?.hostNetCents!=null&&attributionReady?realized(a.hostNetCents)-periodRefundField('host_deduction_cents'):null,
   periodTravelerCommission:realized(integer(r.service_fee_cents||0)),periodHostCommission:realized(integer(a?.hostCommissionCents||0)),periodCleaningRetained:realized(integer(a?.deductions?.cleaning||0)),periodLinenRetained:realized(integer(a?.deductions?.linen||0)),periodAddonsRetained:realized(integer(a?.deductions?.addons||0)),
   deductions:a?.deductions??null,contract:a?.configuration??null,lease:a?.lease?{reference:a.lease.contract_reference,base:a.lease.rent_base,rateBps:a.lease.variable_rent_bps}:null,vatRateBps:a?.vatRateBps??null,vatByCategory:a?.vatByCategory??null,
   invoices:r.invoices,settlements:r.settlements,issues:[...new Set(issues)],payments:payments.map(p=>({amount:p.amount,date:p.date,provider:p.provider,reference:p.providerId})),refunds}
 })
 const search=query.search.toLocaleLowerCase('fr-FR')
 const visible=rows.filter(r=>(!query.paymentStatus||r.paymentStatus===query.paymentStatus)&&(!query.payoutStatus||r.payoutStatus===query.payoutStatus)&&(!query.channel||query.channel==='platform'||query.channel===r.channel)&&(!query.method||r.method===query.method)&&(!search||[r.reference,r.owner,r.guest,r.listing].join(' ').toLocaleLowerCase('fr-FR').includes(search)))
 const totals={reservations:visible.filter(r=>r.periodPaid>0).length,paid:numericSum(visible,'periodPaid'),refunds:numericSum(visible,'periodRefund'),netCollected:numericSum(visible,'netCollected'),partialPayments:sum(visible.filter(r=>r.paymentStatus==='partial').map(r=>r.periodPaid)),companyOwn:numericSum(visible,'periodCompanyOwn'),hostNet:numericSum(visible,'hostNet'),settled:numericSum(visible,'periodSettled'),remaining:numericSum(visible,'remaining'),notEligible:numericSum(visible,'notEligible'),vat:numericSum(visible,'periodVat'),touristTax:numericSum(visible,'periodTouristTax'),stripeFees:numericSum(visible,'stripeFee'),unresolved:visible.filter(r=>r.issues.length).length,adjustments:numericSum(visible,'periodAdjustment')}
 for(const [key,column] of Object.entries({travelerCommission:'periodTravelerCommission',hostCommission:'periodHostCommission',cleaningRetained:'periodCleaningRetained',linenRetained:'periodLinenRetained',addonsRetained:'periodAddonsRetained'}))totals[key]=visible.some(r=>r[column]===null)?null:numericSum(visible,column)
 for(const [key,column] of Object.entries({companyOwn:'periodCompanyOwn',hostNet:'hostNet',remaining:'remaining',vat:'periodVat',touristTax:'periodTouristTax',stripeFees:'stripeFee'}))if(visible.some(r=>r[column]===null))totals[key]=null
 const groupBy=key=>Object.values(visible.reduce((acc,r)=>{const id=key==='owner'?r.ownerId:r.listingId;const g=acc[id]||{id,name:r[key],paid:0,refunds:0,hostNet:0,settled:0,remaining:0,companyOwn:0,reservations:0};for(const [target,source] of Object.entries({paid:'periodPaid',refunds:'periodRefund',hostNet:'hostNet',settled:'periodSettled',remaining:'remaining',companyOwn:'periodCompanyOwn'}))g[target]=r[source]===null||g[target]===null?null:add(g[target],r[source]);g.reservations++;acc[id]=g;return acc},{}))
 const vatGroups=Object.values(visible.reduce((acc,r)=>{if(r.vatRateBps===null)return acc;const k=r.vatRateBps;acc[k]||={rateBps:k,amount:0};acc[k].amount=add(acc[k].amount,r.periodVat??0);return acc},{}))
 const [bank,unmatched,serviceOrders,closure,bankReceipts,taxRemittances,payoutRecords]=await Promise.all([
  admin?client.query("SELECT evidence,observed_at FROM financial_provider_observations WHERE kind='balance' AND provider_id='platform-balance'"):Promise.resolve({rows:[]}),
  admin?client.query("SELECT evidence,provider_id,observed_at FROM financial_provider_observations WHERE kind='payout' AND (evidence->>'effectiveAt')::timestamptz AT TIME ZONE 'America/Martinique' >= $1::date AND (evidence->>'effectiveAt')::timestamptz AT TIME ZONE 'America/Martinique' < ($2::date+1)",[start,end]):Promise.resolve({rows:[]}),
  client.query(`SELECT o.id,l.title,o.total_cents,o.payment_status FROM listing_service_orders o JOIN listings l ON l.id=o.listing_id LEFT JOIN reservation_financial_allocations a ON a.reservation_id=o.reservation_id WHERE ($1::uuid IS NULL OR COALESCE(a.owner_id,NULLIF(o.metadata->>'financialOwnerId','')::uuid)=$1) AND ($2::uuid IS NULL OR o.listing_id=$2) AND o.payment_status IN('paid','refunded','partially_refunded') AND (o.created_at AT TIME ZONE 'America/Martinique')::date BETWEEN $3::date AND $4::date`,[owner,query.listingId||null,start,end]),
  client.query('SELECT period,closed_at,snapshot FROM financial_period_closures WHERE period=$1',[query.month]),
  admin?client.query(`SELECT b.provider_payout_id AS reference,b.amount_cents,b.received_on FROM financial_bank_receipts b JOIN financial_provider_observations o ON o.provider_id=b.provider_payout_id WHERE b.received_on BETWEEN $1 AND $2 AND o.evidence->>'status'='paid' UNION ALL SELECT t.provider_payout_id,t.amount_cents,t.receipt_received_on FROM payout_verification_tests t WHERE t.payout_mode='STRIPE_DIRECT' AND t.status='SUCCEEDED' AND t.reconciliation_status='matched' AND t.receipt_received_on BETWEEN $1 AND $2 AND NOT EXISTS(SELECT 1 FROM financial_bank_receipts b WHERE b.provider_payout_id=t.provider_payout_id)`,[start,end]):Promise.resolve({rows:[]}),
  admin?client.query('SELECT amount_cents,bank_reference,paid_on FROM financial_tax_remittances WHERE period=$1',[query.month]):Promise.resolve({rows:[]}),
  client.query(`SELECT p.id,p.reference,p.listing_id,l.title,p.status,(p.amount*100)::bigint AS amount_cents,EXISTS(SELECT 1 FROM financial_payout_reconciliations v WHERE v.payout_id=p.id) AS reconciled FROM payouts p JOIN listings l ON l.id=p.listing_id WHERE ($1::uuid IS NULL OR EXISTS(SELECT 1 FROM financial_payout_reconciliations v WHERE v.payout_id=p.id AND v.owner_id=$1)) AND ($2::uuid IS NULL OR l.id=$2) AND p.paid_on BETWEEN $3 AND $4 ORDER BY paid_on DESC`,[owner,query.listingId||null,start,end])
 ])
 const rank=(a,b)=>typeof a==='number'&&typeof b==='number'?a-b:String(a??'').localeCompare(String(b??''),'fr')
 visible.sort((a,b)=>(query.direction==='asc'?1:-1)*rank(a[query.sort],b[query.sort])||a.id.localeCompare(b.id))
 const picks=await client.query(`SELECT l.id,l.title FROM listings l WHERE $1::uuid IS NULL OR l.host_id=$1 OR EXISTS(SELECT 1 FROM reservations r JOIN reservation_financial_allocations a ON a.reservation_id=r.id WHERE r.listing_id=l.id AND a.owner_id=$1) ORDER BY l.title`,[owner])
 const hosts=admin?(await client.query("SELECT id,full_name AS name FROM users WHERE role IN('host','admin') AND EXISTS(SELECT 1 FROM listings WHERE host_id=users.id) ORDER BY full_name")).rows:[]
 const issues=visible.flatMap(r=>r.issues.map(message=>({reservationId:r.id,message})))
 if(serviceOrders.rows.length)issues.push({message:'Prestations après réservation à rapprocher séparément : elles ne sont pas ajoutées une seconde fois au devis.',reservationId:null})
 if(payoutRecords.rows.some(p=>!p.reconciled))issues.push({message:'Versements historiques enregistrés sans rapprochement bancaire : ils ne sont pas comptés comme reçus.',reservationId:null})
 const balance=bank.rows[0]?{...bank.rows[0].evidence,observedAt:bank.rows[0].observed_at}:null
 const closed=closure.rows[0]
 const closureInfo=closed?{period:closed.period,closedAt:closed.closed_at,totals:closed.snapshot.totals,lateDelta:{paid:totals.paid-closed.snapshot.totals.paid,refunds:totals.refunds-closed.snapshot.totals.refunds},notice:'État clôturé conservé. Les événements tardifs restent visibles et nécessitent une pièce rectificative.'}:null
 const trend=(await client.query(`SELECT to_char(COALESCE(p.confirmed_at,p.created_at) AT TIME ZONE 'America/Martinique','YYYY-MM') AS month,sum(p.amount*100)::bigint AS amount FROM payment_transactions p JOIN reservations r ON r.id=p.reservation_id JOIN listings l ON l.id=r.listing_id LEFT JOIN reservation_financial_allocations a ON a.reservation_id=r.id LEFT JOIN reservation_pricing_snapshots s ON s.reservation_id=r.id WHERE p.status IN('paid','refunded','partially_refunded') AND ($1::uuid IS NULL OR COALESCE(a.owner_id,NULLIF(s.input->>'financialOwnerId','')::uuid)=$1) AND ($2::uuid IS NULL OR l.id=$2) AND (COALESCE(p.confirmed_at,p.created_at) AT TIME ZONE 'America/Martinique')::date >= date_trunc('month',$3::date)-interval '11 months' AND (COALESCE(p.confirmed_at,p.created_at) AT TIME ZONE 'America/Martinique')::date <= $3::date GROUP BY 1 ORDER BY 1`,[owner,query.listingId||null,end])).rows.map(r=>({id:r.month,name:r.month,paid:integer(r.amount),hostNet:0,settled:0,remaining:0,companyOwn:0}))
 return {role:actor.role,period:{month:query.month,start,end,timeZone:'America/Martinique',basis:'confirmed_payment'},totals,vatGroups,trend,byOwner:groupBy('owner'),byListing:groupBy('listing'),balance,stripePayouts:unmatched.rows.map(r=>({reference:r.provider_id,...r.evidence})),bankReceived:admin&&bankReceipts.rows.length?sum(bankReceipts.rows.map(r=>r.amount_cents)):null,bankReceipts:bankReceipts.rows,taxRemittances:taxRemittances.rows,touristTaxRemitted:admin?sum(taxRemittances.rows.map(r=>r.amount_cents)):null,touristTaxDue:admin&&totals.touristTax!==null?Math.max(0,totals.touristTax-sum(taxRemittances.rows.map(r=>r.amount_cents))):null,payoutRecords:payoutRecords.rows.map(r=>({...r,amount_cents:integer(r.amount_cents),status:r.reconciled?'reconciled':r.status==='scheduled'?'pending':'unverified'})),serviceOrders:serviceOrders.rows,issues,listings:picks.rows,hosts,closure:closureInfo,
  rows:all?visible:visible.slice((query.page-1)*query.pageSize,query.page*query.pageSize),pagination:{page:query.page,pageSize:query.pageSize,total:visible.length},capabilities:{canClose:admin,canInvoice:admin,canExecutePayout:false},notices:['Les montants non attribuables restent inconnus, jamais remplacés par zéro dans le détail.','Les frais Stripe, taxes reversées et virements bancaires non rapprochés ne sont pas présumés payés.','Le mois d’encaissement diffère du séjour et de la reconnaissance comptable des recettes.']}
}
