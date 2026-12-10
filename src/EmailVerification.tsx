import { useEffect, useState } from 'react'
import { ArrowRight, Check, Mail, RefreshCw } from 'lucide-react'
import { apiRequest } from './api'
import type { AccountProfile } from './AccountSettings'

export default function EmailVerification({ token, sessionToken, profile, onVerified, onClose }: { token?: string; sessionToken?: string; profile?: AccountProfile | null; onVerified: (profile?: AccountProfile) => void; onClose: () => void }) {
  const [status, setStatus] = useState<'working' | 'success' | 'error'>('working')
  const [message, setMessage] = useState('Vérification en cours…')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!token) { setStatus(profile?.emailVerified ? 'success' : 'error'); setMessage(profile?.emailVerified ? 'Votre adresse e-mail est déjà vérifiée.' : 'Demandez un nouveau message de vérification depuis votre compte.'); return }
    apiRequest<{ user: AccountProfile }>('/auth/verify-email', undefined, { method: 'POST', body: JSON.stringify({ token }) })
      .then(({ user }) => { setStatus('success'); setMessage('Votre adresse e-mail est vérifiée.'); onVerified(user) })
      .catch((error: unknown) => { setStatus('error'); setMessage(error instanceof Error ? error.message : 'Le lien de vérification est invalide ou expiré.') })
  }, [token])
  const resend = async () => {
    if (!sessionToken) return
    setBusy(true)
    try { await apiRequest('/auth/resend-verification', sessionToken, { method: 'POST', body: '{}' }); setMessage('Si votre compte doit être vérifié, un nouveau message vient d’être envoyé.') } catch (error) { setMessage(error instanceof Error ? error.message : 'Impossible de renvoyer le message.') } finally { setBusy(false) }
  }
  return <main className="verification-page"><section className="verification-card"><div className="verification-icon">{status === 'success' ? <Check size={28} /> : <Mail size={28} />}</div><p className="settings-kicker">SÉCURITÉ DU COMPTE</p><h1>{status === 'success' ? 'Adresse vérifiée' : 'Vérifiez votre adresse e-mail'}</h1><p role={status === 'error' ? 'alert' : 'status'}>{message}</p>{profile?.email && <p className="form-note">Adresse concernée : {profile.email}</p>}{status !== 'success' && sessionToken && !profile?.emailVerified && <button className="button-dark full-button" onClick={() => void resend()} disabled={busy}>{busy ? 'Envoi…' : 'Renvoyer le message'} <RefreshCw size={16} /></button>}<button className="text-button" onClick={onClose}>{status === 'success' ? 'Retour au site' : 'Fermer'} <ArrowRight size={15} /></button></section></main>
}
