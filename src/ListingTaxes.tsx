import { useEffect, useState } from 'react'
import { apiRequest } from './api'
import TaxRules from './TaxRules'

type Profile = { commune: string; code_insee: string | null; stars: number | null; accommodation_category: string | null; enabled: boolean }
const labels = ['Non classé', '1 étoile', '2 étoiles', '3 étoiles', '4 étoiles', '5 étoiles', 'Palace']
export default function ListingTaxes({ token, listingId, admin }: { token: string; listingId: string; admin: boolean }) {
  const [form, setForm] = useState({ commune: '', codeInsee: '', classification: '0', enabled: false })
  const [rules, setRules] = useState<Parameters<typeof TaxRules>[0]['rules']>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(true)
  const load = async () => {
    const data = await apiRequest<{ profile: Profile | null; commune: string; rules: typeof rules }>(`/listings/${listingId}/pricing/taxes`, token)
    const p = data.profile
    setForm({ commune: p?.commune || data.commune, codeInsee: p?.code_insee || '', classification: p?.accommodation_category === 'palace' ? 'palace' : String(p?.stars ?? 0), enabled: p?.enabled || false }); setRules(data.rules)
  }
  useEffect(() => { setBusy(true); void load().catch((reason) => setError(reason.message)).finally(() => setBusy(false)) }, [token, listingId])
  const save = async () => {
    setBusy(true); setError(''); setNotice('')
    try { await apiRequest(`/listings/${listingId}/pricing/taxes`, token, { method: 'PATCH', body: JSON.stringify(form) }); await load(); setNotice('Classement et paramètres fiscaux enregistrés.') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Enregistrement impossible.') }
    finally { setBusy(false) }
  }
  return <section><h2>Taxes</h2><p>Le tarif applicable dépend de la commune, du classement officiel et des dates du séjour.</p>{error && <p role="alert" className="wizard-error">{error}</p>}{notice && <p role="status">{notice}</p>}<form className="listing-editor-form" onSubmit={(event) => { event.preventDefault(); void save() }}><label>Commune fiscale<input required maxLength={120} value={form.commune} onChange={(e) => setForm({ ...form, commune: e.target.value })} /></label><label>Code INSEE (si connu)<input maxLength={20} value={form.codeInsee} onChange={(e) => setForm({ ...form, codeInsee: e.target.value })} /></label><label>Classement touristique<select value={form.classification} onChange={(e) => setForm({ ...form, classification: e.target.value })}>{labels.map((label, index) => <option key={label} value={index === 6 ? 'palace' : String(index)}>{label}</option>)}</select></label><p className="pricing-muted">Palace est une distinction hôtelière distincte du classement des meublés de tourisme.</p><label>Taxe de séjour<select value={String(form.enabled)} onChange={(e) => setForm({ ...form, enabled: e.target.value === 'true' })}><option value="false">Non activée</option><option value="true">Activée — tarif validé obligatoire</option></select></label><p>Sans tarif validé correspondant, le calcul du prix est bloqué avec une anomalie explicite. Les réservations historiques conservent leurs montants.</p><button className="button-dark" disabled={busy}>{busy ? 'Chargement…' : 'Enregistrer les taxes du logement'}</button></form>{admin ? <TaxRules token={token} rules={rules} onSaved={load} /> : <p>Les tarifs de référence sont gérés dans Paramètres → Fiscalité touristique.</p>}</section>
}
