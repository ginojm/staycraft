import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState } from 'react'
import { Plus } from 'lucide-react'
import { apiRequest } from './api'

type ListingType = { name: string; active: boolean }
export default function ListingTypesSettings({ token }: { token: string }) {
  const [types, setTypes] = useState<ListingType[]>([])
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const load = async () => setTypes((await apiRequest<{ types: ListingType[] }>('/admin/listing-types', token)).types)
  useEffect(() => { void load().catch((reason) => setError(reason.message)) }, [token])
  const save = async (type: ListingType) => {
    setBusy(true); setError(''); setNotice('')
    try { await apiRequest('/admin/listing-types', token, { method: 'PUT', body: JSON.stringify(type) }); await load(); setName(''); setNotice('Types de logements enregistrés.') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Enregistrement impossible.') }
    finally { setBusy(false) }
  }
  return <section className="settings-section"><h2>Types de logements</h2><p>Ajoutez les types proposés aux hôtes ou désactivez leur sélection. Les annonces existantes conservent leur catégorie.</p>{error && <ErrorSnackbar>{error}</ErrorSnackbar>}{notice && <p role="status">{notice}</p>}<form className="pricing-fields" onSubmit={(event) => { event.preventDefault(); void save({ name: name.trim(), active: true }) }}><label>Nouveau type de logement<input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required /></label><button className="button-dark" disabled={busy || !name.trim()}><Plus size={16} /> Ajouter</button></form><div className="settings-listings">{types.map((type) => <article key={type.name}><div><strong>{type.name}</strong><small>{type.active ? 'Actif' : 'Désactivé'}</small></div><button type="button" className="settings-status-button" disabled={busy} onClick={() => void save({ ...type, active: !type.active })}>{type.active ? 'Désactiver' : 'Réactiver'}</button></article>)}</div></section>
}
