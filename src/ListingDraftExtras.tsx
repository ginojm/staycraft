import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState } from 'react'
import { apiRequest } from './api'
import { photoUrl } from './data'
import type { ListingDraftValues } from './ListingWizard'

type Addon = { id: string; name: string; description: string; category: string; imageUrl: string; price: number; priceUnit: string }
const fees = [{ code: 'pet_fee', name: 'Frais pour les animaux', mandatory: false }, { code: 'management_fee', name: 'Frais de gestion', mandatory: true }]

export default function ListingDraftExtras({ draft, onChange }: { draft: ListingDraftValues; onChange: (draft: ListingDraftValues) => void }) {
  const [addons, setAddons] = useState<Addon[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const load = async () => {
    setLoading(true); setError('')
    try { setAddons((await apiRequest<{ addons: Addon[] }>('/booking-addons')).addons) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Catalogue indisponible.') }
    finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [])
  const groups = addons.reduce<Record<string, Addon[]>>((result, addon) => { (result[addon.category || 'Autres'] ||= []).push(addon); return result }, {})
  return <section className="wizard-draft-extras">
    <h3>Frais supplémentaires</h3><div className="wizard-fee-grid">{([{ field: 'cleaningFee', label: 'Frais de ménage' }, { field: 'linenFee', label: 'Frais pour le linge de maison' }, { field: 'serviceFee', label: "Frais de service de l’établissement" }] as const).map(({ field, label }) => <label key={field}>{label} (€ / séjour)<input type="number" min="0" max="100000" step="0.01" required value={draft[field]} onChange={(event) => onChange({ ...draft, [field]: event.target.value })} /></label>)}{fees.map((fee) => <label key={fee.code}>{fee.name} (€ / séjour)<input type="number" min="0" max="100000" step="0.01" value={(draft.additionalServices.find((service) => service.code === fee.code)?.amountCents || 0) / 100} onChange={(event) => {
      const amountCents = Math.round(Number(event.target.value) * 100)
      onChange({ ...draft, additionalServices: [...draft.additionalServices.filter((service) => service.code !== fee.code), ...(amountCents > 0 ? [{ ...fee, amountCents, billingUnit: 'stay' as const, commissionable: false }] : [])] })
    }} /></label>)}</div>
    <h3>Catalogue partagé des prestations supplémentaires</h3><p className="wizard-hint">Sélectionnez les prestations proposées pour ce logement. Leur achat reste facultatif pour le voyageur.</p>
    {loading && <p role="status">Chargement du catalogue…</p>}{error && <div role="alert"><ErrorSnackbar>{error}</ErrorSnackbar><button type="button" className="text-button" onClick={() => void load()}>Réessayer</button></div>}
    {!loading && !error && !addons.length && <p>Aucune prestation disponible dans le catalogue partagé.</p>}
    {Object.entries(groups).map(([category, items]) => <details className="pricing-catalog-group wizard-catalog-group" key={category}><summary className="pricing-catalog-group-header"><strong>{category}</strong><span>{items.length} options · {items.filter((item) => draft.selectedCatalogAddonIds?.includes(item.id)).length} sélectionnées</span></summary>{items.map((addon) => <label className="wizard-catalog-option" key={addon.id}><input type="checkbox" checked={draft.selectedCatalogAddonIds?.includes(addon.id) ?? false} onChange={(event) => onChange({ ...draft, selectedCatalogAddonIds: event.target.checked ? [...(draft.selectedCatalogAddonIds || []), addon.id] : (draft.selectedCatalogAddonIds || []).filter((id) => id !== addon.id) })} /><img src={photoUrl(addon.imageUrl, 120)} alt="" loading="lazy" /><span><strong>{addon.name}</strong><small>{addon.description}</small></span><strong>{Number(addon.price).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' })}<small>{addon.priceUnit === 'hour' ? 'Par heure' : 'Par séjour'}</small></strong></label>)}</details>)}
  </section>
}
