import { z } from 'zod'
import { calculateVariableRent } from './contract-rent.js'

export const contractSchema=z.object({
 model:z.enum(['commercial_lease','commission']),contractReference:z.string().trim().min(2).max(160),
 cleaning:z.enum(['company','host','not_charged']).default('company'),linen:z.enum(['company','host','not_charged']),addons:z.enum(['company','host','not_charged']),
 hostCommissionVatRateBps:z.number().int().min(0).max(10000).nullable(),
 hostCommissionVatDebtor:z.enum(['host','company']).nullable(),monthlyCommissionInvoice:z.boolean().default(false),
 payoutAfterCheckout:z.literal(true), validated:z.literal(true)
}).strict()
export const currentFinancialMonth=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Martinique',year:'numeric',month:'2-digit'}).format(new Date())
export const integer=value=>{if(typeof value!=='number'&&(typeof value!=='string'||!/^[-]?\d+$/.test(value)))throw new Error('Montant financier absent ou invalide.');const n=Number(value);if(!Number.isSafeInteger(n))throw new Error('Montant financier non entier ou hors limites.');return n}
export const sum=values=>values.reduce((a,b)=>integer(a+integer(b)),0)
export const prorate=(amount,numerator,denominator)=>{
 if(!denominator)return 0
 const n=BigInt(integer(amount))*BigInt(integer(numerator)),d=BigInt(integer(denominator))
 return integer(Number((n+(n<0n?-d/2n:d/2n))/d))
}
export function allocateFinancialSnapshot({quote,configuration,lease,ownerId,contractVersionId}){
 const c=contractSchema.parse(configuration),t=quote.totals,errors=[]
 if(quote.commission?.travelerCommissionVatCents>0)errors.push('Commission voyageur avec TVA intégrée : ventilation fiscale à valider avant attribution.')
 const vat=quote.input?.billingVat
 if(!vat||vat.addedToTotal!==true)errors.push('Ventilation HT/TVA historique non exploitable sans revue.')
 const rate=vat?.rateBps
 if(!Number.isInteger(rate))errors.push('Taux de TVA de vente absent du snapshot.')
 const lodging=integer(t.grossLodgingCents-t.discountsCents)
 const parts={lodging,cleaning:integer(t.cleaningCents),linen:integer(t.linenCents),addons:integer(t.addonsCents),travelerCommission:integer(t.serviceFeeCents)}
 const vatByCategory=Object.fromEntries(Object.entries(parts).map(([k,v])=>[k,Number.isInteger(rate)?prorate(v,rate,10000):0]))
 // Mirror the existing quote's exact rounding. Never reprice a reservation.
 const quotedVat=integer(t.vatCents??vat?.amountCents??0)
 const residual=quotedVat-sum(Object.values(vatByCategory))
 const roundingCategory=['travelerCommission','addons','linen','cleaning','lodging'].find(k=>parts[k]>0)||'lodging'
 vatByCategory[roundingCategory]+=residual
 if(Math.abs(residual)>3)errors.push('Écart de ventilation TVA : contrôle du devis requis.')
 for(const category of ['cleaning','linen','addons'])if(c[category]==='not_charged'&&parts[category])errors.push(`${category} facturé malgré une configuration non facturée.`)
 const hostCommission=integer(t.hostCommissionCents)
 let hostCommissionVat=0,hostNet=null,hostGross=null,companyOwn=null
 const deductions={cleaning:c.cleaning==='company'?parts.cleaning:0,linen:c.linen==='company'?parts.linen:0,addons:c.addons==='company'?parts.addons:0}
 const operating=sum([lodging,parts.cleaning,parts.linen,parts.addons,parts.travelerCommission])
 if(c.model==='commercial_lease'){
  if(!lease||lease.contract_reference!==c.contractReference||lease.owner_id!==ownerId||lease.legal_validation_status!=='validated'||lease.accounting_validation_status!=='validated')errors.push('Bail applicable et validations juridique/comptable requis.')
  if(lease){
   hostGross=calculateVariableRent({lodgingHt:lodging,annexHt:operating-lodging,lodgingVat:vatByCategory.lodging,annexVat:quotedVat-vatByCategory.lodging},lease)
   hostNet=hostGross
   companyOwn=operating-hostNet
  }
 }else{
  if(hostCommission&&(c.hostCommissionVatRateBps===null||c.hostCommissionVatDebtor===null))errors.push('TVA et redevable de la commission hôte non validés.')
  hostCommissionVat=hostCommission&&c.hostCommissionVatRateBps!==null?prorate(hostCommission,c.hostCommissionVatRateBps,10000):0
  hostGross=lodging+sum(['cleaning','linen','addons'].filter(k=>c[k]==='host').map(k=>parts[k]))
  hostNet=hostGross-hostCommission-(c.hostCommissionVatDebtor==='host'?hostCommissionVat:0)
  companyOwn=sum(Object.values(deductions))+parts.travelerCommission+hostCommission
 }
 if(hostNet!==null&&hostNet<0)errors.push('Retenues supérieures aux recettes contractuellement attribuables.')
 if(sum(Object.values(parts))+quotedVat+integer(t.touristTaxCents)!==integer(t.travelerTotalCents))errors.push('Total du devis non concordant avec ses composantes.')
 return {version:1,ownerId,contractVersionId,configuration:c,lease:lease||null,parts,vatByCategory,vatRateBps:rate??null,vatCents:quotedVat,
  travelerTotalCents:integer(t.travelerTotalCents),touristTaxCents:integer(t.touristTaxCents),hostCommissionCents:c.model==='commission'?hostCommission:0,hostCommissionVatCents:hostCommissionVat,
  companyOwnCents:errors.length?null:companyOwn,hostGrossCents:errors.length?null:hostGross,hostNetCents:errors.length?null:hostNet,deductions,errors}
}

export async function attachFinancialContext(client,quote,listing){
 const policy=(await client.query('SELECT * FROM financial_contract_versions WHERE listing_id=$1 AND owner_id=$2 AND effective_from<=now() ORDER BY effective_from DESC LIMIT 1',[listing.id,listing.host_id])).rows[0]
 quote.input.financialOwnerId=listing.host_id
 quote.input.cleaningBeneficiary=policy?.configuration.cleaning||'company'
 quote.input.commission=quote.commission
 if(!policy)return quote
 const lease=policy.configuration.model==='commercial_lease'?(await client.query(`SELECT c.*,to_char(starts_on,'YYYY-MM-DD') AS starts_on,to_char(ends_on,'YYYY-MM-DD') AS ends_on FROM commercial_leases c WHERE listing_id=$1 AND owner_id=$2 AND starts_on<=$3 AND (ends_on IS NULL OR ends_on>=$4)`,[listing.id,listing.host_id,quote.input.checkIn,quote.input.checkOut])).rows[0]:null
 quote.input.financialAllocation=allocateFinancialSnapshot({quote,configuration:policy.configuration,lease,ownerId:listing.host_id,contractVersionId:policy.id})
 return quote
}
