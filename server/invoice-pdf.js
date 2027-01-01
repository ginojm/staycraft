function ascii(value) {
  return String(value ?? '')
    .replace(/[’‘]/g, "'")
    .replace(/[“”«»]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/[·•]/g, '-')
    .replace(/…/g, '...')
    .replace(/œ/g, 'oe')
    .replace(/Œ/g, 'OE')
    .replace(/æ/g, 'ae')
    .replace(/Æ/g, 'AE')
    .replace(/€/g, 'EUR')
    .replace(/\u00a0/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
}

function escapePdf(value) { return ascii(value).replace(/([\\()])/g, '\\$1') }

// Shared, paginated document writer. Existing invoices retain their renderer.
export function renderTextPagesPdf(lines,title='FoyalStays') {
  const wrapped=lines.flatMap(value=>{const words=ascii(value).split(/\s+/).flatMap(word=>word.match(/.{1,85}/g)||['']),out=[];let line='';for(const word of words){if((line+' '+word).length>90&&line){out.push(line);line=''}line+=(line?' ':'')+word}out.push(line);return out})
  const pages=[];for(let i=0;i<wrapped.length;i+=43)pages.push(wrapped.slice(i,i+43))
  if(!pages.length)pages.push([])
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  const ids=[]
  for(const [index,content] of pages.entries()){
    const id=objects.length+1;ids.push(`${id} 0 R`)
    const commands=['0.14 0.23 0.33 rg',`BT /F1 19 Tf 42 795 Td (${escapePdf(title)}) Tj ET`,...content.map((v,i)=>`BT /F1 9 Tf 42 ${765-i*16} Td (${escapePdf(v)}) Tj ET`),`BT /F1 8 Tf 42 34 Td (FoyalStays - GINOT-IMMO SAS | ${index+1}/${pages.length}) Tj ET`].join('\n')+'\n'
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id+1} 0 R >>`,`<< /Length ${Buffer.byteLength(commands,'latin1')} >>\nstream\n${commands}endstream`)
  }
  objects[1]=`<< /Type /Pages /Kids [${ids.join(' ')}] /Count ${pages.length} >>`
  let pdf='%PDF-1.4\n';const offsets=[0]
  objects.forEach((v,i)=>{offsets.push(Buffer.byteLength(pdf,'latin1'));pdf+=`${i+1} 0 obj\n${v}\nendobj\n`})
  const start=Buffer.byteLength(pdf,'latin1')
  pdf+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.slice(1).map(v=>String(v).padStart(10,'0')+' 00000 n \n').join('')}trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf,'latin1')
}

export function renderMonthlyInvoicePdf(invoice,lines){
  const issuer=invoice.issuer_snapshot,customer=invoice.customer_snapshot,money=n=>(Number(n)/100).toFixed(2)+' EUR'
  const taxGroups=new Map()
  for(const l of lines)taxGroups.set(l.vat_rate_bps,(taxGroups.get(l.vat_rate_bps)||0)+l.vat_cents)
  return renderTextPagesPdf([
    `FACTURE ${invoice.invoice_number} | Emise le ${new Date(invoice.issued_at).toLocaleDateString('fr-FR')}`,
    `${issuer.legalName} ${issuer.legalForm||''} - Enseigne ${issuer.tradingName||'FoyalStays'}`,
    `${issuer.addressLine} - ${issuer.postalCode} ${issuer.city}`,
    `SIREN / RCS : ${issuer.registrationNumber} | TVA intracommunautaire : ${issuer.vatNumber||'Non renseignee'}`,
    issuer.shareCapital?`Capital social : ${issuer.shareCapital}`:'',
    issuer.siret?`SIRET : ${issuer.siret}`:'',issuer.rcs?`RCS : ${issuer.rcs}`:'',
    `DESTINATAIRE : ${customer.name} | ${customer.email||''}`,customer.address||'',
    `PERIODE : ${customer.billingPeriod||''}`,'COMMISSIONS CONTRACTUELLES - PAS DE REFACTURATION DU SEJOUR VOYAGEUR',
    ...lines.flatMap(l=>[l.description,`HT ${money(l.subtotal_excl_vat_cents)} | TVA ${l.vat_rate_bps/100} % : ${money(l.vat_cents)} | TTC ${money(l.total_cents)}`]),
    `TOTAL HT : ${money(invoice.subtotal_excl_vat_cents)}`,...[...taxGroups].map(([rate,vat])=>`TVA ${rate/100} % : ${money(vat)}`),`TOTAL TTC : ${money(invoice.total_cents)}`,
    issuer.legalMentions||issuer.legalNotices||'',issuer.paymentTerms||'',
    'Cette facture correspond uniquement aux prestations et commissions contractuelles listees. Elle ne constitue pas un ordre de virement.'
  ],'FoyalStays | Facture mensuelle')
}
function text(commands, value, x, y, size = 10, bold = false) { commands.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${escapePdf(value)}) Tj ET`) }
function line(commands, x1, y1, x2, y2, color = '0.82 0.85 0.88') { commands.push(`${color} RG 0.7 w ${x1} ${y1} m ${x2} ${y2} l S`) }
function dateLabel(value) {
  if (!value) return '—'
  const raw = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '—'
  const parsed = new Date(`${raw}T12:00:00Z`)
  return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleDateString('fr-FR')
}

export function renderInvoicePdf({ invoice, lines, reservation }) {
  if(invoice.customer_snapshot?.billingPeriod)return renderMonthlyInvoicePdf(invoice,lines)
  const commands = []
  commands.push('0.14 0.23 0.33 rg')
  text(commands, invoice.issuer_snapshot?.tradingName || 'FoyalStays', '48', '790', 22, true)
  text(commands, invoice.issuer_snapshot?.legalName || 'GINOT-IMMO SAS', '48', '770', 10)
  commands.push('0.14 0.23 0.33 rg')
  text(commands, 'FACTURE', '410', '790', 22, true)
  text(commands, invoice.invoice_number, '410', '770', 10, true)
  text(commands, `Emise le ${new Date(invoice.issued_at).toLocaleDateString('fr-FR')}`, '410', '754', 9)
  line(commands, 48, 735, 547, 735, '0.14 0.23 0.33')

  text(commands, 'EMETTEUR', '48', '705', 8, true)
  text(commands, invoice.issuer_snapshot?.legalName || 'GINOT-IMMO SAS', '48', '687', 11, true)
  text(commands, invoice.issuer_snapshot?.addressLine || '', '48', '671', 9)
  text(commands, `${invoice.issuer_snapshot?.postalCode || ''} ${invoice.issuer_snapshot?.city || ''}`, '48', '657', 9)
  text(commands, `SIREN / RCS : ${invoice.issuer_snapshot?.registrationNumber || '—'}`, '48', '643', 9)
  text(commands, `TVA intracommunautaire : ${invoice.issuer_snapshot?.vatNumber || '—'}`, '48', '629', 9)

  text(commands, 'FACTURE A', '330', '705', 8, true)
  text(commands, invoice.customer_snapshot?.name || '', '330', '687', 11, true)
  text(commands, invoice.customer_snapshot?.email || '', '330', '671', 9)
  text(commands, invoice.customer_snapshot?.address || '', '330', '657', 9)
  line(commands, 48, 605, 547, 605)

  text(commands, 'DETAILS DU SEJOUR', '48', '578', 8, true)
  text(commands, reservation?.title || invoice.customer_snapshot?.listingTitle || 'Reservation StayCraft', '48', '558', 13, true)
  const checkIn = reservation?.check_in || invoice.customer_snapshot?.checkIn
  const checkOut = reservation?.check_out || invoice.customer_snapshot?.checkOut
  text(commands, `Du ${dateLabel(checkIn)} au ${dateLabel(checkOut)}`, '48', '540', 10)
  text(commands, `Reference reservation : ${invoice.customer_snapshot?.reservationId || invoice.reservation_id || '—'}`, '48', '524', 9)
  line(commands, 48, 500, 547, 500)

  text(commands, 'DESCRIPTION', '48', '478', 8, true)
  text(commands, 'QTE', '350', '478', 8, true)
  text(commands, 'PRIX UNITAIRE', '405', '478', 8, true)
  text(commands, 'TOTAL', '505', '478', 8, true)
  line(commands, 48, 466, 547, 466)
  let y = 444
  for (const invoiceLine of lines) {
    text(commands, invoiceLine.description, '48', String(y), 9)
    text(commands, String(invoiceLine.quantity), '355', String(y), 9)
    text(commands, `${(Number(invoiceLine.unit_amount_excl_vat_cents) / 100).toFixed(2)} EUR`, '400', String(y), 9)
    text(commands, `${(Number(invoiceLine.total_cents) / 100).toFixed(2)} EUR`, '492', String(y), 9)
    line(commands, 48, y - 10, 547, y - 10)
    y -= 28
  }
  y -= 10
  line(commands, 350, y + 12, 547, y + 12, '0.14 0.23 0.33')
  text(commands, 'TOTAL TTC', '360', String(y - 8), 13, true)
  text(commands, `${(Number(invoice.total_cents) / 100).toFixed(2)} EUR`, '470', String(y - 8), 13, true)
  const vatGroups = new Map()
  for (const invoiceLine of lines.filter((item) => item.category !== 'tourist_tax')) {
    const rate = Number(invoiceLine.vat_rate_bps || 0)
    vatGroups.set(rate, (vatGroups.get(rate) || 0) + Number(invoiceLine.vat_cents || 0))
  }
  if (!vatGroups.size) vatGroups.set(Number(invoice.issuer_snapshot?.vatDefaultRateBps || 0), Number(invoice.vat_cents || 0))
  let vatY = y - 25
  for (const [rate, vat] of vatGroups) {
    text(commands, `dont TVA ${(rate / 100).toLocaleString('fr-FR')} % : ${(vat / 100).toFixed(2)} EUR`, '360', String(vatY), 8)
    vatY -= 12
  }
  text(commands, 'Merci pour votre reservation.', '48', '75', 9)
  text(commands, `${invoice.issuer_snapshot?.legalName || 'GINOT-IMMO SAS'} · Enseigne commerciale : ${invoice.issuer_snapshot?.tradingName || 'FoyalStays'}`, '48', '58', 8)

  const content = `${commands.join('\n')}\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
  ]
  let pdf = '%PDF-1.4\n'; const offsets = [0]
  for (let index = 0; index < objects.length; index += 1) { offsets.push(Buffer.byteLength(pdf, 'latin1')); pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n` }
  const xref = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n `).join('\n')}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}
