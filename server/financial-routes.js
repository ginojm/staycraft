import { z } from 'zod'
import { randomUUID,createHash } from 'node:crypto'
import { pool } from './db.js'
import { contractSchema,currentFinancialMonth,sum } from './financial-allocation.js'
import { buildFinancialReport,reportQuery,periodBounds,projectClosedFinancialReport } from './financial-reporting.js'
import { financialArchive,financialCsv,renderMonthlyFinancialPdf } from './monthly-financial-documents.js'
import { renderInvoicePdf,renderMonthlyInvoicePdf } from './invoice-pdf.js'
import { reconcileFinancialStripe,reconcileFinancialPayment,storeFinancialObservation } from './financial-stripe-reconciliation.js'

const uuid=z.string().uuid(),month=z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})}
const audit=(client,actor,action,reference)=>client.query('INSERT INTO financial_reporting_audit(actor_id,action,reference) VALUES($1,$2,$3)',[actor.id,action,reference])
const entity=async client=>(await client.query('SELECT * FROM billing_legal_entity_versions WHERE valid_from<=CURRENT_DATE AND (valid_to IS NULL OR valid_to>=CURRENT_DATE) ORDER BY valid_from DESC,version_no DESC LIMIT 1')).rows[0]||null
export function registerFinancialRoutes(app,auth,route,{getStripe=()=>null}={}){
 const originalRoute=route
 route=handler=>originalRoute(async(req,res,next)=>{try{return await handler(req,res,next)}catch(error){if([400,403,404,409,422].includes(error.status))return res.status(error.status).json({error:error.message});throw error}})
 const access=route(async(req,res,next)=>{const a=(await pool.query('SELECT id,role,full_name,email_verified_at,is_active FROM users WHERE id=$1',[req.userId])).rows[0];if(!a?.is_active||!a.email_verified_at||!['admin','host'].includes(a.role))return res.status(403).json({error:'Accès réservé à un hôte ou Superhôte actif et vérifié.'});req.financeActor=a;next()})
 const admin=(req,res,next)=>req.financeActor.role==='admin'?next():res.status(403).json({error:'Action réservée au Superhôte.'})
 const recent=req=>{if(!req.authIssuedAt||Date.now()/1000-req.authIssuedAt>900)fail(403,'Reconnectez-vous avant cette opération financière administrative.')}
 const scopedQuery=req=>{const q=reportQuery.parse(req.query);if(req.financeActor.role!=='admin'&&q.ownerId&&q.ownerId!==req.userId)fail(403,'Les données des autres hôtes sont privées.');return q}
 const transaction=async fn=>{for(let attempt=0;attempt<3;attempt++){const c=await pool.connect();try{await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');const result=await fn(c);await c.query('COMMIT');return result}catch(e){await c.query('ROLLBACK');if(attempt<2&&['40001','23505'].includes(e.code))continue;if(e.code==='23505')fail(409,'Référence déjà enregistrée. Actualisez pour consulter le document existant.');throw e}finally{c.release()}}}
 const download=(res,data,name,type)=>res.set({'Content-Type':type,'Content-Disposition':`attachment; filename="${name}"`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).send(data)
 const scopedReport=async(client,actor,q,options)=>{
  const report=await buildFinancialReport(client,actor,q,options)
  report.entity=await entity(client)
  if(report.closure&&!q.start&&!q.end){
   const closed=(await client.query('SELECT period,closed_at,snapshot FROM financial_period_closures WHERE period=$1',[q.month])).rows[0]
   const frozen=projectClosedFinancialReport(closed.snapshot,actor,q,closed,report)
   if(!options?.all)frozen.rows=frozen.rows.slice((q.page-1)*q.pageSize,q.page*q.pageSize)
   return frozen
  }
  if(actor.role!=='admin'&&report.closure)report.closure={period:report.closure.period,closedAt:report.closure.closedAt,notice:report.closure.notice}
  return report
 }
 app.get('/api/finance/overview',auth,access,route(async(req,res)=>{res.json(await scopedReport(pool,req.financeActor,scopedQuery(req)))}))
 app.get('/api/finance/reservations/:id',auth,access,route(async(req,res)=>{
  uuid.parse(req.params.id)
  const id=req.params.id,owner=(await pool.query(`SELECT COALESCE(a.owner_id,NULLIF(s.input->>'financialOwnerId','')::uuid) AS owner_id FROM reservations r JOIN listings l ON l.id=r.listing_id LEFT JOIN reservation_financial_allocations a ON a.reservation_id=r.id LEFT JOIN reservation_pricing_snapshots s ON s.reservation_id=r.id WHERE r.id=$1`,[id])).rows[0]
  if(!owner||req.financeActor.role!=='admin'&&owner.owner_id!==req.userId)return res.status(404).json({error:'Réservation introuvable.'})
  const q=scopedQuery(req),report=await scopedReport(pool,req.financeActor,q,{all:true}),row=report.rows.find(r=>r.id===id)
  if(!row)return res.status(404).json({error:'Réservation absente de cette période d’encaissement.'})
  res.json({reservation:row})
 }))
 app.get('/api/finance/export.csv',auth,access,route(async(req,res)=>download(res,financialCsv(await scopedReport(pool,req.financeActor,scopedQuery(req),{all:true})),'finances.csv','text/csv; charset=utf-8')))
 app.get('/api/finance/preview.pdf',auth,access,route(async(req,res)=>download(res,renderMonthlyFinancialPdf(await scopedReport(pool,req.financeActor,scopedQuery(req),{all:true})),'apercu-financier.pdf','application/pdf')))
 app.get('/api/finance/contracts',auth,access,route(async(req,res)=>{
  res.json({contracts:(await pool.query(`SELECT c.*,l.title FROM financial_contract_versions c JOIN listings l ON l.id=c.listing_id WHERE $1::uuid IS NULL OR c.owner_id=$1 ORDER BY effective_from DESC`,[req.financeActor.role==='admin'?null:req.userId])).rows})
 }))
 app.post('/api/finance/contracts',auth,access,admin,route(async(req,res)=>{
  recent(req)
  const input=z.object({listingId:uuid,effectiveFrom:z.string().datetime({offset:true}),configuration:contractSchema}).strict().parse(req.body)
  if(Date.parse(input.effectiveFrom)<Date.now()-60000)fail(400,'Une nouvelle configuration doit prendre effet maintenant ou dans le futur ; les réservations existantes restent inchangées.')
  const listing=(await pool.query('SELECT host_id FROM listings WHERE id=$1',[input.listingId])).rows[0]
  if(!listing)fail(404,'Logement introuvable.')
  const result=await transaction(async c=>{
   const row=(await c.query('INSERT INTO financial_contract_versions(listing_id,owner_id,effective_from,configuration,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *',[input.listingId,listing.host_id,input.effectiveFrom,input.configuration,req.userId])).rows[0]
   await audit(c,req.financeActor,'contract_version_created',row.id);return row
  });res.status(201).json({contract:result})
 }))
 app.post('/api/finance/reconcile',auth,access,admin,route(async(req,res)=>{
  recent(req);const q=reportQuery.parse(req.body),bounds=periodBounds(q)
  const result=await reconcileFinancialStripe(pool,getStripe(),{...bounds,environment:process.env.APP_ENV||'development'})
  await audit(pool,req.financeActor,'stripe_read_reconciliation',`${bounds.start}/${bounds.end}`);res.json(result)
 }))
 app.get('/api/finance/documents',auth,access,route(async(req,res)=>{
  const q=scopedQuery(req)
  res.json({documents:(await pool.query(`SELECT id,reference,period,document_type,owner_id,created_at,invoice_id,snapshot->'totals' AS totals FROM financial_monthly_documents WHERE period=$1 AND ($2::uuid IS NULL OR owner_id=$2) ORDER BY created_at DESC`,[q.month,req.financeActor.role==='admin'?q.ownerId||null:req.userId])).rows})
 }))
 app.post('/api/finance/refunds/allocate',auth,access,admin,route(async(req,res)=>{
  recent(req)
  const cents=z.number().int().min(0)
  const input=z.object({refundId:uuid,creditInvoiceId:uuid,hostDeductionCents:cents,companyHtCents:cents,vatCents:cents,touristTaxCents:cents,confirmed:z.literal(true)}).strict().parse(req.body)
  const result=await transaction(async c=>{
   const refund=(await c.query(`SELECT f.*,(f.amount*100)::bigint AS amount_cents,p.reservation_id,a.snapshot FROM payment_refunds f JOIN payment_transactions p ON p.id=f.payment_id JOIN reservation_financial_allocations a ON a.reservation_id=p.reservation_id WHERE f.id=$1 AND f.status='succeeded' FOR UPDATE OF f`,[input.refundId])).rows[0]
   if(!refund||refund.snapshot.errors.length)fail(409,'Remboursement ou répartition initiale non validés.')
   await c.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE',[refund.reservation_id])
   const old=(await c.query('SELECT * FROM financial_refund_allocations WHERE refund_id=$1',[input.refundId])).rows[0]
   if(old)return old
   const credit=(await c.query("SELECT * FROM billing_invoices WHERE id=$1 AND invoice_type='credit' AND status='issued' AND reservation_id=$2",[input.creditInvoiceId,refund.reservation_id])).rows[0]
   if(!credit||credit.total_cents!==Number(refund.amount_cents)||credit.vat_cents!==input.vatCents||credit.tourist_tax_cents!==input.touristTaxCents)fail(409,'La pièce rectificative doit correspondre au remboursement, à sa TVA et à sa taxe de séjour.')
   if(sum([input.hostDeductionCents,input.companyHtCents,input.vatCents,input.touristTaxCents])!==Number(refund.amount_cents))fail(400,'La ventilation doit égaler exactement le remboursement en centimes.')
   const previous=(await c.query(`SELECT COALESCE(sum(a.host_deduction_cents),0)::bigint AS host,COALESCE(sum(a.company_ht_cents),0)::bigint AS company FROM financial_refund_allocations a JOIN payment_refunds f ON f.id=a.refund_id JOIN payment_transactions p ON p.id=f.payment_id WHERE p.reservation_id=$1`,[refund.reservation_id])).rows[0]
   if(Number(previous.host)+input.hostDeductionCents>refund.snapshot.hostNetCents||Number(previous.company)+input.companyHtCents>refund.snapshot.companyOwnCents)fail(409,'Répartition supérieure aux droits initiaux figés.')
   const row=(await c.query('INSERT INTO financial_refund_allocations(refund_id,credit_invoice_id,host_deduction_cents,company_ht_cents,vat_cents,tourist_tax_cents,approved_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[input.refundId,input.creditInvoiceId,input.hostDeductionCents,input.companyHtCents,input.vatCents,input.touristTaxCents,req.userId])).rows[0]
   await audit(c,req.financeActor,'refund_allocation_approved',input.refundId);return row
  });res.json(result)
 }))
 app.post('/api/finance/bank-receipts',auth,access,admin,route(async(req,res)=>{
  recent(req)
  const input=z.object({payoutReference:z.string().regex(/^po_[A-Za-z0-9_]+$/).max(180),bankReference:z.string().trim().min(5).max(180),receivedOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),confirmed:z.literal(true)}).strict().parse(req.body)
  if(input.receivedOn>new Date().toISOString().slice(0,10))fail(400,'Réception future interdite.')
  const result=await transaction(async c=>{
   const observation=(await c.query("SELECT evidence FROM financial_provider_observations WHERE provider_id=$1 AND kind='payout'",[input.payoutReference])).rows[0]
   if(!observation||observation.evidence.status!=='paid')fail(409,'Payout principal non rapproché comme payé auprès de Stripe.')
   const row=(await c.query('INSERT INTO financial_bank_receipts(provider_payout_id,bank_reference,received_on,amount_cents,confirmed_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(provider_payout_id) DO NOTHING RETURNING *',[input.payoutReference,input.bankReference,input.receivedOn,observation.evidence.amountCents,req.userId])).rows[0]
   await audit(c,req.financeActor,'company_bank_receipt_confirmed',input.payoutReference);return row||{existing:true}
  });res.json(result)
 }))
 app.post('/api/finance/tax-remittances',auth,access,admin,route(async(req,res)=>{
  recent(req)
  const input=z.object({month,amountCents:z.number().int().positive(),bankReference:z.string().trim().min(5).max(180),paidOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),confirmed:z.literal(true)}).strict().parse(req.body)
  if(input.paidOn>new Date().toISOString().slice(0,10))fail(400,'Paiement futur interdit.')
  const result=await transaction(async c=>{
   const row=(await c.query('INSERT INTO financial_tax_remittances(period,amount_cents,bank_reference,paid_on,confirmed_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT(bank_reference) DO NOTHING RETURNING id',[input.month,input.amountCents,input.bankReference,input.paidOn,req.userId])).rows[0]
   await audit(c,req.financeActor,'tourist_tax_remittance_confirmed',input.bankReference);return row||{existing:true}
  });res.json(result)
 }))
 const findDocument=async(req)=>{
  const doc=(await pool.query('SELECT * FROM financial_monthly_documents WHERE id=$1',[uuid.parse(req.params.id)])).rows[0]
  if(!doc||req.financeActor.role!=='admin'&&doc.owner_id!==req.userId)fail(404,'Document introuvable.')
  return doc
 }
 const invoicePdf=async(id,client=pool)=>{
  const invoice=(await client.query('SELECT * FROM billing_invoices WHERE id=$1',[id])).rows[0]
  const lines=(await client.query('SELECT * FROM billing_invoice_lines WHERE invoice_id=$1 ORDER BY id',[id])).rows
  return invoice.customer_snapshot?.billingPeriod?renderMonthlyInvoicePdf(invoice,lines):renderInvoicePdf({invoice,lines,reservation:null})
 }
 const persistedPdf=async(doc,client=pool)=>{
  const cached=(await client.query('SELECT pdf_data FROM financial_document_renderings WHERE document_id=$1',[doc.id])).rows[0]
  if(cached)return cached.pdf_data
  const pdf=doc.invoice_id?await invoicePdf(doc.invoice_id,client):renderMonthlyFinancialPdf(doc.snapshot,{reference:doc.reference,issuedAt:doc.created_at,entity:doc.snapshot.entity,owner:doc.snapshot.ownerName})
  await client.query('INSERT INTO financial_document_renderings(document_id,renderer_version,sha256,pdf_data) VALUES($1,1,$2,$3) ON CONFLICT(document_id) DO NOTHING',[doc.id,createHash('sha256').update(pdf).digest('hex'),pdf])
  return (await client.query('SELECT pdf_data FROM financial_document_renderings WHERE document_id=$1',[doc.id])).rows[0].pdf_data
 }
 app.get('/api/finance/documents/:id/pdf',auth,access,route(async(req,res)=>{
  const doc=await findDocument(req),pdf=await persistedPdf(doc)
  download(res,pdf,doc.reference+'.pdf','application/pdf')
 }))
 app.get('/api/finance/documents/:id/archive',auth,access,route(async(req,res)=>{
  const doc=await findDocument(req),files=[{name:doc.reference+'.pdf',data:await persistedPdf(doc)}]
  const applicable=req.financeActor.role==='admin'?doc.snapshot.rows.flatMap(r=>r.invoices.map(i=>i.id)):(await pool.query('SELECT invoice_id FROM financial_monthly_documents WHERE owner_id=$1 AND period=$2 AND invoice_id IS NOT NULL',[req.userId,doc.period])).rows.map(r=>r.invoice_id)
  const ids=[...new Set(applicable)].filter(id=>id!==doc.invoice_id)
  if(ids.length>500)fail(409,'Dossier trop volumineux : téléchargez les pièces individuellement.')
  for(const [index,id] of ids.entries())files.push({name:`facture-${index+1}.pdf`,data:await invoicePdf(id)})
  download(res,financialArchive(files),`dossier-${doc.reference}.zip`,'application/zip')
 }))
 app.post('/api/finance/documents',auth,access,route(async(req,res)=>{
  const input=z.object({month,ownerId:uuid.optional(),type:z.enum(['statement','invoice']).default('statement'),confirmed:z.literal(true)}).strict().parse(req.body)
  if(req.financeActor.role!=='admin'&&input.ownerId&&input.ownerId!==req.userId)fail(403,'Document réservé à son bénéficiaire.')
  if(input.type==='invoice'&&req.financeActor.role!=='admin')fail(403,'Seul le Superhôte peut émettre une facture de la société.')
  const ownerId=req.financeActor.role==='admin'?input.ownerId||null:req.userId,scope=ownerId||'platform'
  const result=await transaction(async c=>{
   await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`financial-document:${scope}:${input.month}`])
   const old=(await c.query('SELECT id,reference FROM financial_monthly_documents WHERE scope_key=$1 AND period=$2 AND document_type=$3',[scope,input.month,input.type])).rows[0]
   if(old)return {...old,existing:true}
   const q=reportQuery.parse({month:input.month,...(ownerId?{ownerId}:{})})
   const report=await scopedReport(c,req.financeActor,q,{all:true})
   if(!report.entity)fail(409,'Configurez l’identité juridique active avant émission.')
   if(!report.rows.length)fail(409,'Aucun encaissement confirmé dans cette période.')
   report.ownerName=ownerId?report.byOwner[0]?.name:null
   let invoiceId=null,reference=`RF-${input.month}-${randomUUID().slice(0,12)}`
   if(input.type==='invoice'){
    recent(req)
    if(!ownerId||report.ownerName?.replace(/[^a-z0-9]/gi,'').toUpperCase()==='GINOTIMMOSAS')fail(409,'La société ne peut pas se facturer à elle-même.')
    if(input.month>=currentFinancialMonth())fail(409,'La facturation mensuelle exige une période terminée.')
    if(report.issues.length||report.rows.some(r=>r.contract?.model!=='commission'||!r.contract.monthlyCommissionInvoice||r.contract.hostCommissionVatDebtor!=='host'||r.paymentStatus!=='paid'||r.periodPaid!==r.paid||r.hostCommission<=0))fail(409,'Facturation non justifiée : commissions, TVA, contrat mensuel ou rapprochement incomplets. Un bail commercial nécessite un relevé de loyer variable, pas une facture de commission.')
    const reservationIds=report.rows.map(r=>r.id)
    const duplicate=await c.query(`SELECT 1 FROM financial_invoice_coverage WHERE reservation_id=ANY($1::uuid[]) UNION ALL SELECT 1 FROM billing_invoice_lines il JOIN billing_invoices i ON i.id=il.invoice_id WHERE i.status='issued' AND (il.metadata->>'reservationId')=ANY($2::text[]) AND (il.metadata->>'kind'='host_commission' OR lower(il.description) LIKE '%commission%hôte%' OR lower(il.description) LIKE '%commission%hote%') LIMIT 1`,[reservationIds,reservationIds])
    if(duplicate.rowCount)fail(409,'Une commission de cette période a déjà été facturée : utilisez le document existant ou une pièce rectificative.')
    const owner=(await c.query('SELECT u.full_name,u.email,u.address,t.legal_name FROM users u LEFT JOIN account_tax_profiles t ON t.user_id=u.id WHERE u.id=$1',[ownerId])).rows[0]
    const normalize=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/gi,'').toUpperCase()
    if(normalize(owner?.legal_name||owner?.full_name)===normalize(report.entity.legal_name))fail(409,'L’émetteur et le destinataire représentent la même entité juridique : aucune auto-facturation.')
    if(!owner?.address)fail(409,'Adresse de facturation du destinataire manquante.')
    const e=report.entity,totalHt=sum(report.rows.map(r=>r.hostCommission)),vat=sum(report.rows.map(r=>r.hostCommissionVat))
    const seq=(await c.query('UPDATE billing_invoice_sequences SET next_value=next_value+1,updated_at=now() WHERE id=true RETURNING next_value-1 AS value')).rows[0]
    reference=`${e.invoice_prefix}-${new Date().getUTCFullYear()}-${String(seq.value).padStart(6,'0')}`
    const issuer={...e.legal_details,legalName:e.legal_name,tradingName:e.trading_name,legalForm:e.legal_form,registrationNumber:e.registration_number,vatNumber:e.vat_number,addressLine:e.address_line,postalCode:e.postal_code,city:e.city}
    invoiceId=(await c.query(`INSERT INTO billing_invoices(invoice_number,invoice_type,status,issuer_snapshot,customer_snapshot,subtotal_excl_vat_cents,vat_cents,total_cents,issued_at,created_by) VALUES($1,'final','issued',$2,$3,$4,$5,$6,now(),$7) RETURNING id`,[reference,issuer,{name:owner.legal_name||owner.full_name,email:owner.email,address:owner.address,billingPeriod:input.month,listingTitle:`Commissions contractuelles - ${input.month}`},totalHt,vat,totalHt+vat,req.userId])).rows[0].id
    for(const r of report.rows){
     await c.query(`INSERT INTO billing_invoice_lines(invoice_id,category,description,unit_amount_excl_vat_cents,subtotal_excl_vat_cents,vat_rate_bps,vat_cents,total_cents,metadata) VALUES($1,'annex',$2,$3,$3,$4,$5,$6,$7)`,[invoiceId,`Commission hôte - ${r.listing} - ${r.id}`,r.hostCommission,r.contract.hostCommissionVatRateBps,r.hostCommissionVat,r.hostCommission+r.hostCommissionVat,{kind:'host_commission',reservationId:r.id,contractReference:r.contract.contractReference}])
     await c.query("INSERT INTO financial_invoice_coverage(reservation_id,category,invoice_id) VALUES($1,'host_commission',$2)",[r.id,invoiceId])
    }
   }
   const doc=(await c.query('INSERT INTO financial_monthly_documents(reference,scope_key,owner_id,period,document_type,snapshot,invoice_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[reference,scope,ownerId,input.month,input.type,report,invoiceId,req.userId])).rows[0]
   const id=doc.id
   await persistedPdf(doc,c)
   await audit(c,req.financeActor,'monthly_document_issued',id)
   return {id,reference,existing:false}
  });res.status(result.existing?200:201).json(result)
 }))
 app.post('/api/finance/close',auth,access,admin,route(async(req,res)=>{
  recent(req);const input=z.object({month,confirmed:z.literal(true)}).strict().parse(req.body)
  if(input.month>=currentFinancialMonth())fail(409,'Seule une période terminée peut être clôturée.')
  const result=await transaction(async c=>{
   await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`financial-close:${input.month}`])
   const old=(await c.query('SELECT period,closed_at FROM financial_period_closures WHERE period=$1',[input.month])).rows[0];if(old)return old
   const report=await scopedReport(c,req.financeActor,reportQuery.parse({month:input.month}),{all:true})
   if(!report.entity||report.issues.length||!report.rows.length)fail(409,'Clôture bloquée : identité juridique, encaissements ou rapprochements à vérifier.')
   await c.query('INSERT INTO financial_period_closures(period,snapshot,closed_by) VALUES($1,$2,$3)',[input.month,report,req.userId]);await audit(c,req.financeActor,'period_closed',input.month)
   return {period:input.month,closed:true}
  });res.json(result)
 }))
 app.post('/api/finance/settlements/confirm',auth,access,admin,route(async(req,res)=>{
  recent(req)
  const input=z.object({payoutId:uuid,reservationId:uuid,amountCents:z.number().int().positive(),bankReference:z.string().trim().min(5).max(180),receivedOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),confirmed:z.literal(true)}).strict().parse(req.body)
  if(input.receivedOn>new Date().toISOString().slice(0,10))fail(400,'Date de réception future interdite.')
  const result=await transaction(async c=>{
   const payout=(await c.query('SELECT *, (amount*100)::bigint AS total_cents FROM payouts WHERE id=$1 FOR UPDATE',[input.payoutId])).rows[0]
   const a=(await c.query('SELECT a.* FROM reservation_financial_allocations a JOIN reservations r ON r.id=a.reservation_id WHERE reservation_id=$1 AND r.listing_id=$2',[input.reservationId,payout?.listing_id||null])).rows[0]
   if(!payout||!a||a.snapshot.errors.length)fail(409,'Versement ou attribution contractuelle non concordants.')
   await c.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE',[input.reservationId])
   const eligibility=(await c.query(`SELECT r.check_out<=CURRENT_DATE AS ended,r.total_amount*100 AS expected,COALESCE((SELECT sum(p.amount*100) FROM payment_transactions p WHERE p.reservation_id=r.id AND p.status IN('paid','refunded','partially_refunded')),0) AS paid,EXISTS(SELECT 1 FROM payment_refunds f JOIN payment_transactions p ON p.id=f.payment_id WHERE p.reservation_id=r.id AND f.status='succeeded') AS refunded,COALESCE((SELECT sum(v.amount_cents) FROM financial_payout_reconciliations v WHERE v.reservation_id=r.id),0) AS settled FROM reservations r WHERE r.id=$1`,[input.reservationId])).rows[0]
   const previous=(await c.query('SELECT id,amount_cents,reservation_id FROM financial_payout_reconciliations WHERE bank_reference=$1',[input.bankReference])).rows[0]
   if(previous){if(previous.amount_cents!==input.amountCents||previous.reservation_id!==input.reservationId)fail(409,'Référence bancaire déjà utilisée pour une autre opération.');return previous}
   if(!eligibility.ended||Number(eligibility.paid)!==Number(eligibility.expected)||eligibility.refunded||Number(eligibility.settled)+input.amountCents>a.snapshot.hostNetCents)fail(409,'Net hôte non éligible ou dépassement du droit contractuel. Rapprochez les remboursements et paiements avant confirmation.')
   const used=(await c.query('SELECT COALESCE(sum(amount_cents),0)::bigint AS amount FROM financial_payout_reconciliations WHERE payout_id=$1',[input.payoutId])).rows[0]
   if(Number(used.amount)+input.amountCents>Number(payout.total_cents))fail(409,'Rapprochement supérieur au versement enregistré.')
   const row=(await c.query('INSERT INTO financial_payout_reconciliations(payout_id,reservation_id,owner_id,amount_cents,bank_reference,received_on,confirmed_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',[input.payoutId,input.reservationId,a.owner_id,input.amountCents,input.bankReference,input.receivedOn,req.userId])).rows[0]
   await audit(c,req.financeActor,'bank_receipt_confirmed',row.id);return row
  });res.json(result)
 }))
 return {reconcileCheckout:async reference=>{
  if(!getStripe()?.refunds?.list)return
  const payment=(await pool.query("SELECT id,reservation_id,provider_payment_id,(amount*100)::bigint AS amount_cents FROM payment_transactions WHERE provider='stripe' AND provider_payment_id=$1 AND status IN('paid','refunded','partially_refunded')",[reference])).rows[0]
  if(payment)await reconcileFinancialPayment(pool,getStripe(),payment,process.env.APP_ENV||'development')
 },webhook:async event=>{
  // Called only after the application's existing signature and environment checks.
  if(!event.account&&event.type.startsWith('payout.')){
   const known=(await pool.query("SELECT evidence FROM financial_provider_observations WHERE provider_id=$1 AND kind='payout'",[event.data.object.id])).rows[0]
   if(!known)return
   const payout=await getStripe().payouts.retrieve(event.data.object.id)
   if(payout.livemode!==((process.env.APP_ENV||'development')==='production')||payout.currency!=='eur'||payout.amount!==known.evidence.amountCents)fail(409,'Payout principal non concordant.')
   await storeFinancialObservation(pool,payout.id,'payout',null,{...known.evidence,status:payout.status});return
  }
  if(event.account||!['charge.refunded','charge.dispute.created','charge.dispute.closed'].includes(event.type))return
  const object=event.data.object,chargeId=object.object==='charge'?object.id:object.charge
  if(!chargeId)return
  const records=(await pool.query(`SELECT p.id,p.reservation_id,p.provider_payment_id,(p.amount*100)::bigint AS amount_cents FROM payment_transactions p JOIN financial_provider_observations o ON o.provider_id=p.provider_payment_id WHERE o.evidence->>'chargeId'=$1`,[chargeId])).rows
  for(const p of records)await reconcileFinancialPayment(pool,getStripe(),p,process.env.APP_ENV||'development')
 }}
}
