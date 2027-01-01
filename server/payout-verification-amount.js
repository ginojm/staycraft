export const verificationAmountCents=100
export const verificationCompany='GINOT_IMMO_SAS'
export const verificationCompanyName='GINOT-IMMO SAS'
export const verificationAmountLabel=cents=>`${(cents/100).toFixed(2).replace('.',',')} €`
export const isVerificationCompanyBank=bank=>String(bank?.holder_name||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]/g,'')==='GINOTIMMOSAS'
