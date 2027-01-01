// Shared by the existing billing statements and the frozen booking allocation.
export function calculateVariableRent({lodgingHt,annexHt,lodgingVat,annexVat},lease){
 const lodging=lease.rent_base.startsWith('lodging')
 const ht=lodging?lodgingHt:lodgingHt+annexHt
 const vat=lodging?lodgingVat:lodgingVat+annexVat
 const base=ht+(lease.rent_base.endsWith('including_vat')&&!lease.rent_base.endsWith('excluding_vat')?vat:0)
 if(![base,Number(lease.variable_rent_bps)].every(Number.isSafeInteger)||base<0||lease.variable_rent_bps<0||lease.variable_rent_bps>10000)throw new Error('Assiette ou taux du loyer variable invalide.')
 const result=Number((BigInt(base)*BigInt(lease.variable_rent_bps)+5000n)/10000n)
 if(!Number.isSafeInteger(result))throw new Error('Loyer variable hors limites.')
 return result
}
