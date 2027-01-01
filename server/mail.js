import nodemailer from 'nodemailer'
import { verificationTtlHours, verificationUrl } from './email-verification.js'
import { isStaging } from './config.js'

const smtpHost = isStaging ? 'mailpit' : process.env.SMTP_HOST
const smtpPort = isStaging ? 1025 : Number(process.env.SMTP_PORT || 1025)
const smtpUser = process.env.SMTP_USER
const smtpPassword = process.env.SMTP_PASSWORD
const mailFrom = process.env.SMTP_FROM || 'StayCraft <noreply@staycraft.local>'
const tlsMode = isStaging ? 'disabled' : process.env.SMTP_TLS_MODE || 'disabled'
const escapeHtml = (value) => String(value).replace(/[&<>'"]/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  "'": '&#39;',
  '"': '&quot;',
}[character]))

const transporter = smtpHost
  ? nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: tlsMode === 'implicit',
      requireTLS: tlsMode === 'starttls',
      tls: { rejectUnauthorized: true },
      auth: smtpUser ? { user: smtpUser, pass: smtpPassword || '' } : undefined,
    })
  : null

export async function sendPayoutVerificationNotice({to,simulated=false,amountCents=100}) {
  if(!transporter)return false
  await transporter.sendMail({from:mailFrom,to,subject:`${simulated?'SIMULATION — ':''}Confirmation de votre virement de vérification`,text:`${simulated?'Simulation uniquement, aucun fonds déplacé.\n\n':''}Votre virement de vérification de ${(amountCents/100).toFixed(2).replace('.',',')} € est annoncé payé par Stripe. Confirmez sa réception sur le relevé bancaire professionnel pour terminer la vérification.\n\nLibellé demandé : FOYALSTAYS.FR (affichage final selon la banque).`})
  return true
}

export async function sendBookingConfirmation({ to, guestName, title, checkIn, checkOut, total, invoiceNumber, invoiceUrl }) {
  if (!transporter) {
    console.warn('SMTP is not configured; booking confirmation email was not sent.')
    return false
  }

  await transporter.sendMail({
    from: mailFrom,
    to,
    subject: `Votre réservation StayCraft — ${title}`,
    text: `Bonjour ${guestName},\n\nVotre réservation pour « ${title} » est confirmée.\nDates : ${checkIn} au ${checkOut}\nTotal : ${total.toFixed(2)} €${invoiceUrl ? `\n\nVotre facture${invoiceNumber ? ` (${invoiceNumber})` : ''} est disponible ici : ${invoiceUrl}` : ''}\n\nMerci de votre confiance,\nStayCraft`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#24352d"><h1>Réservation confirmée</h1><p>Bonjour ${escapeHtml(guestName)},</p><p>Votre réservation pour <strong>${escapeHtml(title)}</strong> est confirmée.</p><p>Dates : <strong>${escapeHtml(checkIn)}</strong> au <strong>${escapeHtml(checkOut)}</strong><br>Total : <strong>${total.toFixed(2)} €</strong></p>${invoiceUrl ? `<p><a href="${escapeHtml(invoiceUrl)}" style="display:inline-block;padding:12px 18px;background:#24352d;color:#fff;text-decoration:none;border-radius:6px">Voir votre facture${invoiceNumber ? ` ${escapeHtml(invoiceNumber)}` : ''}</a></p>` : ''}<p>Merci de votre confiance,<br>StayCraft</p></div>`,
  })
  return true
}

export async function sendEmailVerification({ to, name, token }) {
  if (!transporter) {
    console.warn('SMTP is not configured; email verification was not sent.')
    return false
  }
  const link = verificationUrl(token)
  await transporter.sendMail({
    from: mailFrom,
    to,
    subject: 'Vérifiez votre adresse e-mail StayCraft',
    text: `Bonjour ${name},\n\nVérifiez votre adresse e-mail dans les ${verificationTtlHours} heures : ${link}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#24352d"><h1>Vérifiez votre adresse e-mail</h1><p>Bonjour ${escapeHtml(name)},</p><p>Confirmez votre adresse e-mail pour activer toutes les fonctionnalités de votre compte.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 18px;background:#24352d;color:#fff;text-decoration:none;border-radius:6px">Vérifier mon adresse</a></p><p>Ce lien expire dans ${verificationTtlHours} heures. Si vous n'êtes pas à l'origine de cette demande, ignorez ce message.</p></div>`,
  })
  return true
}
