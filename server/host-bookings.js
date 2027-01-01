import {pool} from './db.js'
export function registerHostBookings(app,auth,route){
 app.get('/api/host/bookings',auth,route(async(req,res)=>{
  const user=(await pool.query("SELECT role FROM users WHERE id=$1 AND is_active AND email_verified_at IS NOT NULL AND role IN('host','admin')",[req.userId])).rows[0]
  if(!user)return res.status(403).json({error:'Accès réservé aux hôtes vérifiés.'})
  const settings=(await pool.query('SELECT commission_model,traveler_rate_bps,host_rate_bps FROM pricing_platform_settings WHERE id=true')).rows[0]
  const rows=(await pool.query(`SELECT r.id,l.title,l.cover_image_url AS image,g.full_name AS guest,to_char(r.check_in,'YYYY-MM-DD') AS "checkIn",to_char(r.check_out,'YYYY-MM-DD') AS "checkOut",r.status,r.guests,(r.total_amount*100)::int AS total,s.gross_lodging_cents,s.discounts_cents,s.cleaning_cents,s.linen_cents,s.addons_cents,s.service_fee_cents,s.tourist_tax_cents,s.host_net_cents,s.host_commission_cents,s.input,a.snapshot AS allocation,
   COALESCE((SELECT sum(f.amount*100) FROM payment_refunds f JOIN payment_transactions p ON p.id=f.payment_id WHERE p.reservation_id=r.id AND f.status='succeeded'),0)::bigint AS refunded,
   COALESCE((SELECT sum(p.amount*100) FROM payment_transactions p WHERE p.reservation_id=r.id AND p.status IN('paid','refunded','partially_refunded')),0)::bigint AS collected
   FROM reservations r JOIN listings l ON l.id=r.listing_id JOIN users g ON g.id=r.guest_id LEFT JOIN reservation_pricing_snapshots s ON s.reservation_id=r.id LEFT JOIN reservation_financial_allocations a ON a.reservation_id=r.id
   WHERE l.host_id=$1 ORDER BY r.created_at DESC,r.id`,[req.userId])).rows
  const feeRows=rows.length?(await pool.query(`SELECT p.reservation_id,
   CASE WHEN count(*)=count(o.evidence->>'feeCents') THEN sum((o.evidence->>'feeCents')::bigint)::bigint ELSE NULL END AS fee
   FROM payment_transactions p LEFT JOIN financial_provider_observations o ON o.provider_id=p.provider_payment_id AND o.kind='charge'
   WHERE p.reservation_id=ANY($1::uuid[]) AND p.status IN('paid','refunded','partially_refunded') GROUP BY p.reservation_id`,[rows.map(r=>r.id)])).rows:[]
  res.json({bookings:rows.map(r=>{
   const a=r.allocation,own=a?.ownerId===req.userId,valid=own&&!a.errors.length&&Number(r.refunded)===0
   const indicative=!a&&r.host_net_cents!==null&&Number(r.refunded)===0
   const commission=r.input?.commission
   const retainedCleaning=r.input?.cleaningBeneficiary==='host'?0:(r.cleaning_cents||0)
   // Traveler commissions already include the commissionable supplements in
   // their base. Do not add their prices again without a frozen attribution.
   const base=valid?a.companyOwnCents:indicative?r.service_fee_cents-(commission?.travelerCommissionVatCents||0)+r.host_commission_cents+retainedCleaning:null
   const fee=feeRows.find(f=>f.reservation_id===r.id)?.fee
   const stripeFee=fee==null?null:Number(fee)
   return {id:r.id,title:r.title,image:r.image,guest:r.guest,checkIn:r.checkIn,checkOut:r.checkOut,status:r.status,guests:r.guests,total:r.total,collected:Number(r.collected),refunded:Number(r.refunded),
    hostNet:valid?a.hostNetCents:indicative?Math.max(0,r.host_net_cents-retainedCleaning):null,companyOwn:valid?a.companyOwnCents:indicative&&r.host_commission_cents===0?r.service_fee_cents+retainedCleaning:null,estimated:indicative,economicModel:commission||null,currentModel:settings||null,contract:valid?a.configuration.contractReference:null,lease:valid&&a.configuration.model==='commercial_lease',
    breakdown:r.gross_lodging_cents===null?null:{lodging:r.gross_lodging_cents,discount:r.discounts_cents,cleaning:r.cleaning_cents,linen:r.linen_cents,addons:r.addons_cents,serviceFee:r.service_fee_cents,touristTax:r.tourist_tax_cents,vat:r.input?.billingVat?.amountCents??null},
    hostCommission:valid?a.hostCommissionCents:indicative?r.host_commission_cents:null,hostCommissionVat:valid?a.hostCommissionVatCents:null,deductions:valid?a.deductions:indicative?{cleaning:retainedCleaning,linen:null,addons:null}:null,
    travelerCommission:r.gross_lodging_cents===null?null:commission?.travelerCommissionCents??r.service_fee_cents,
    platformNet:base===null?null:base-(stripeFee??0),platformNetProvisional:!valid||stripeFee===null,stripeFee,
    hostCommissionVatDeducted:valid&&a.configuration.hostCommissionVatDebtor==='host'?a.hostCommissionVatCents:0,
    warning:valid?null:indicative?'Montants tarifaires enregistrés, indicatifs : le net contractuel définitif dépend du bail, du bénéficiaire des prestations et de la TVA. Les frais plateforme affichés ne sont pas un bénéfice net. Aucun taux actuel n’a été appliqué rétroactivement.':'Net à vérifier : répartition contractuelle historique manquante, bénéficiaire différent ou remboursement à rapprocher.'}
  })})
 }))
}
