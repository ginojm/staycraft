import { renderTextPagesPdf } from './invoice-pdf.js'
const money=n=>n==null?'A VERIFIER':(n/100).toFixed(2)+' EUR'
export function renderMonthlyFinancialPdf(report,{reference='APERCU - NON EMIS',issuedAt=new Date().toISOString(),entity=null,owner=null}={}){
 const legal=entity||report.entity
 const lines=[reference,`GENERE LE ${new Date(issuedAt).toLocaleString('fr-FR',{timeZone:'America/Martinique'})} | PERIODE ${report.period.start} au ${report.period.end}`,`Date d'encaissement en America/Martinique ; periode du sejour distincte.`,
  'RELEVE FINANCIER - CE DOCUMENT NE CONSTITUE PAS UNE FACTURE',
  legal?`${legal.legal_name} ${legal.legal_form} | ${legal.address_line}, ${legal.postal_code} ${legal.city}`:'Identite juridique non configuree : emission definitive impossible.',
  legal?`SIREN / RCS ${legal.registration_number} | TVA ${legal.vat_number||'Non renseignee'}`:'',owner?`BENEFICIAIRE : ${owner}`:'SYNTHESE GLOBALE GINOT-IMMO SAS',
  ...Object.entries({Encaissements:report.totals.paid,Remboursements:report.totals.refunds,'Net encaisse':report.totals.netCollected,'Recettes propres identifiees HT':report.totals.companyOwn,'Frais Stripe rapproches':report.totals.stripeFees,'TVA ventilee':report.totals.vat,'Taxe de sejour collectee':report.totals.touristTax,'Net attribuable aux hotes':report.totals.hostNet,'Versements bancaires confirmes':report.totals.settled,'Reste a verser':report.totals.remaining}).map(([k,v])=>`${k} : ${money(v)}`),
  `Reservations encaissees : ${report.totals.reservations} | Dossiers a verifier : ${report.totals.unresolved}`,
  ...report.vatGroups.map(v=>`TVA ${(v.rateBps/100).toFixed(2)} % : ${money(v.amount)}`),
  'DETAIL PAR HOTE',...report.byOwner.map(g=>`${g.name} | encaisse ${money(g.paid)} | net hote ${money(g.hostNet)} | verse ${money(g.settled)} | reste ${money(g.remaining)}`),
  'DETAIL PAR LOGEMENT',...report.byListing.map(g=>`${g.name} | encaisse ${money(g.paid)} | net hote ${money(g.hostNet)} | verse ${money(g.settled)} | reste ${money(g.remaining)}`),
  'DETAIL DES RESERVATIONS'
 ]
 for(const r of report.rows)lines.push(`${r.reference} | ${r.guest} | ${r.listing} | Hote ${r.owner}`,`Sejour ${r.checkIn} au ${r.checkOut} | ${r.nights} nuits | Encaissement ${r.paidOn}`,`Contrat ${r.contract?.contractReference||'MANQUANT'} | ${r.lease?'Loyer variable - '+r.lease.base+' - '+r.lease.rateBps/100+' %':'Recettes attribuees selon contrat'}`,`Hebergement HT ${money(r.lodging)} | Menage HT ${money(r.cleaning)} | Linge HT ${money(r.linen)} | Prestations HT ${money(r.addons)}`,`Commission voyageur ${money(r.travelerCommission)} | Commission hote HT ${money(r.hostCommission)} | TVA commission ${money(r.hostCommissionVat)}`,`Retenues menage ${money(r.deductions?.cleaning)} | linge ${money(r.deductions?.linen)} | prestations ${money(r.deductions?.addons)}`,`TVA vente ${money(r.vat)} | Taxe sejour ${money(r.touristTax)} | Total paye ${money(r.paid)} | Rembourse ${money(r.refunded)}`,`Frais Stripe ${money(r.stripeFee)} | Recettes propres HT ${money(r.companyOwn)} | Brut hote HT ${money(r.hostGross)} | Net hote ${money(r.hostNet)}`,`Verse confirme ${money(r.settled)} | Reste ${money(r.remaining)} | Paiement ${r.paymentStatus} | Versement ${r.payoutStatus}`,...r.settlements.map(p=>`Virement bancaire ${p.reference} | ${p.date} | ${money(p.amount)}`),...r.issues.map(i=>'A VERIFIER : '+i),'')
 lines.push('RAPPROCHEMENT',report.balance?`Solde Stripe observe : disponible ${money(report.balance.availableCents)} ; en attente ${money(report.balance.pendingCents)} ; ${report.balance.observedAt}`:'Solde Stripe non rapproche.',`Recu sur le compte bancaire de la societe : ${money(report.bankReceived)}`,`Taxes deja reversees : non rapprochees, ne pas presumer zero.`,...report.notices)
 return renderTextPagesPdf(lines,'FoyalStays | Gestion financiere mensuelle')
}
export const csvEscape=value=>{let text=String(value??'');if(typeof value==='string'&&/^(\s*[=+\-@]|[\t\r])/.test(text))text="'"+text;return '"'+text.replaceAll('"','""')+'"'}
export function financialCsv(report){
 const columns=['reference','guest','owner','listing','bookedAt','checkIn','checkOut','paidOn','nights','lodging','cleaning','linen','addons','travelerCommission','hostCommission','vat','touristTax','paid','stripeFee','refunded','companyOwn','hostNet','settled','remaining','paymentStatus','payoutStatus']
 const numeric=columns.slice(9,24)
 return '\ufeff'+[columns.map(c=>numeric.includes(c)?c+'_cents_EUR':c),...report.rows.map(r=>columns.map(c=>r[c]))].map(row=>row.map(csvEscape).join(';')).join('\r\n')
}
// ZIP "stored" entries: no dependency or external executable, no file paths from clients.
export function financialArchive(files){
 if(files.length>1000||files.reduce((n,f)=>n+f.data.length,0)>64*1024*1024)throw Object.assign(new Error('Dossier supérieur à 64 Mo : téléchargez les pièces séparément.'),{status:409})
 let offset=0;const local=[],central=[]
 const crc=buffer=>{let c=0xffffffff;for(const byte of buffer){c^=byte;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0)}return(c^0xffffffff)>>>0}
 for(const file of files){const name=Buffer.from(file.name),body=file.data,checksum=crc(body),h=Buffer.alloc(30);h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt32LE(checksum,14);h.writeUInt32LE(body.length,18);h.writeUInt32LE(body.length,22);h.writeUInt16LE(name.length,26);local.push(h,name,body);const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);c.writeUInt32LE(checksum,16);c.writeUInt32LE(body.length,20);c.writeUInt32LE(body.length,24);c.writeUInt16LE(name.length,28);c.writeUInt32LE(offset,42);central.push(c,name);offset+=h.length+name.length+body.length}
  // Valid deterministic DOS date: 1980-01-01. Document dates remain inside PDFs.
  for(let i=0;i<local.length;i+=3)local[i].writeUInt16LE(33,12)
  for(let i=0;i<central.length;i+=2)central[i].writeUInt16LE(33,14)
  const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16)
 return Buffer.concat([...local,directory,end])
}
