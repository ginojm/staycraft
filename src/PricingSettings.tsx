import { useEffect, useState } from 'react'
import { apiRequest } from './api'

type Settings = { enabled: boolean; commission_model: 'traveler_only' | 'shared' | 'host_only'; traveler_rate_bps: number; host_rate_bps: number; vat_rate_bps: number }

export default function PricingSettings({ token }: { token: string }) {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  useEffect(() => { void apiRequest<{ settings: Settings }>('/admin/pricing/settings', token).then((result) => setSettings(result.settings)).catch((reason) => setError(reason instanceof Error ? reason.message : 'Impossible de charger la tarification.')) }, [token])
  if (error) return <p className="wizard-error" role="alert">{error}</p>
  if (!settings) return <p role="status">Chargement de la tarification…</p>
  const save = async () => {
    setMessage(''); setError('')
    try { const result = await apiRequest<{ settings: Settings }>('/admin/pricing/settings', token, { method: 'PATCH', body: JSON.stringify({ enabled: settings.enabled, commissionModel: settings.commission_model, travelerRateBps: settings.traveler_rate_bps, hostRateBps: settings.host_rate_bps, vatRateBps: settings.vat_rate_bps }) }); setSettings(result.settings); setMessage('Configuration enregistrée. Les snapshots existants restent inchangés.') } catch (reason) { setError(reason instanceof Error ? reason.message : 'Impossible d’enregistrer la tarification.') }
  }
  return <section className="settings-section"><div className="settings-section-heading"><div><h2>Moteur tarifaire</h2><p>Configuration centralisée des commissions. Aucun reversement Stripe n’est activé ici.</p></div></div><div className="dialog-form"><label><input type="checkbox" checked={settings.enabled} onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} /> Activer les nouvelles politiques</label><label>Modèle<select value={settings.commission_model} onChange={(event) => setSettings({ ...settings, commission_model: event.target.value as Settings['commission_model'] })}><option value="traveler_only">Commission voyageur</option><option value="shared">Partagée voyageur / hôte</option><option value="host_only">Commission hôte</option></select></label><label>Taux voyageur (%)<input type="number" min="0" max="100" step="0.01" value={settings.traveler_rate_bps / 100} onChange={(event) => setSettings({ ...settings, traveler_rate_bps: Math.round(Number(event.target.value) * 100) })} /></label><label>Taux hôte (%)<input type="number" min="0" max="100" step="0.01" value={settings.host_rate_bps / 100} onChange={(event) => setSettings({ ...settings, host_rate_bps: Math.round(Number(event.target.value) * 100) })} /></label><label>TVA sur commission (%)<input type="number" min="0" max="100" step="0.01" value={settings.vat_rate_bps / 100} onChange={(event) => setSettings({ ...settings, vat_rate_bps: Math.round(Number(event.target.value) * 100) })} /></label><button className="button-dark" onClick={() => void save()}>Enregistrer</button>{message && <p role="status">{message}</p>}{error && <p className="wizard-error" role="alert">{error}</p>}</div></section>
}
