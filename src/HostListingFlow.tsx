import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState, type FormEvent } from 'react'
import { ArrowRight, Copy, FileText, Home, Plus, Trash2, X } from 'lucide-react'
import { apiRequest } from './api'
import ListingWizard, { type ListingDraftValues } from './ListingWizard'
import type { Stay } from './data'

type HostListing = Stay & { status?: string }
type Draft = { id: string; source_listing_id: string | null; step: number; payload: Partial<ListingDraftValues>; source_title?: string; source_image?: string; updated_at: string }
type CopyField = 'basics' | 'amenities' | 'description' | 'photos' | 'pricing' | 'address'

export default function HostListingFlow({ token, profileName, onClose, onPublished, toast }: { token: string; profileName?: string; onClose: () => void; onPublished: (listing: Stay) => void; toast: string }) {
  const [listings, setListings] = useState<HostListing[]>([])
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [active, setActive] = useState<Draft | null>(null)
  const [sourceId, setSourceId] = useState('')
  const [copy, setCopy] = useState<CopyField[]>(['basics', 'amenities', 'description', 'photos', 'pricing'])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pendingDelete, setPendingDelete] = useState<Draft | null>(null)

  const load = async () => {
    const [listingResult, draftResult] = await Promise.all([
      apiRequest<{ listings: HostListing[] }>('/host/listings', token),
      apiRequest<{ drafts: Draft[] }>('/host/drafts', token),
    ])
    setListings(listingResult.listings)
    setDrafts(draftResult.drafts)
  }
  useEffect(() => { void load().catch((reason) => setError(reason instanceof Error ? reason.message : 'Impossible de charger vos annonces.')) }, [])

  const createDraft = async (duplicate = false) => {
    setBusy(true); setError('')
    try {
      const result = await apiRequest<{ draft: Draft }>('/host/drafts', token, { method: 'POST', body: JSON.stringify({ sourceListingId: duplicate ? sourceId : null, copy: duplicate ? copy : [], payload: {} }) })
      setDrafts((current) => [result.draft, ...current]); setActive(result.draft)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Impossible de créer le brouillon.') } finally { setBusy(false) }
  }
  const saveDraft = async (values: ListingDraftValues, step: number) => {
    if (!active) return
    const payload = { ...values, location: `${values.city.trim()}, ${values.country.trim()}` }
    const result = await apiRequest<{ draft: Draft }>(`/host/drafts/${active.id}`, token, { method: 'PATCH', body: JSON.stringify({ payload, step }) })
    setActive(result.draft); setDrafts((current) => current.map((draft) => draft.id === result.draft.id ? result.draft : draft))
  }
  const publish = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!active) return
    const form = new FormData(event.currentTarget)
    await saveDraft({ ...active.payload, title: String(form.get('title') ?? ''), category: String(form.get('category') ?? ''), city: String(form.get('location') ?? '').split(',')[0] ?? '', country: String(form.get('location') ?? '').split(',').at(-1)?.trim() ?? '', image: String(form.get('image') ?? ''), description: String(form.get('description') ?? ''), price: String(form.get('price') ?? ''), cleaningFee: String(form.get('cleaningFee') ?? ''), linenFee: String(form.get('linenFee') ?? '0'), serviceFee: String(form.get('serviceFee') ?? '0') } as ListingDraftValues, 4)
    const result = await apiRequest<{ listing: Stay }>(`/host/drafts/${active.id}/publish`, token, { method: 'POST' })
    onPublished(result.listing)
  }
  const removeDraft = async (draft: Draft) => {
    setBusy(true); setError('')
    try {
      await apiRequest(`/host/drafts/${draft.id}`, token, { method: 'DELETE' })
      setDrafts((current) => current.filter((item) => item.id !== draft.id))
      setPendingDelete(null)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Impossible de supprimer le brouillon.') }
    finally { setBusy(false) }
  }
  if (active) return <ListingWizard onClose={() => setActive(null)} onPublish={publish} toast={toast} initialDraft={active.payload} onStepSave={saveDraft} onSaveAndExit={saveDraft} />
  return <main className="listing-wizard"><header className="listing-wizard-header"><span className="listing-wizard-brand"><Home size={25} /> Foyaltoloman</span><button type="button" className="wizard-exit" onClick={onClose}>Fermer <X size={16} /></button></header><section className="wizard-panel host-listing-home"><p className="wizard-eyebrow">DEVENIR HÔTE</p><h1>{profileName ? `Nous sommes ravis de vous revoir, ${profileName.split(' ')[0]}.` : 'Créez votre annonce'}</h1><p>Préparez votre logement à votre rythme. Vos informations restent enregistrées dans un brouillon jusqu’à votre publication.</p>{error && <ErrorSnackbar>{error}</ErrorSnackbar>}<div className="host-listing-options"><button type="button" className="host-listing-card" disabled={busy} onClick={() => void createDraft()}><Plus size={24} /><strong>Créer une annonce</strong><span>Commencer avec un formulaire vierge</span></button><button type="button" className="host-listing-card" disabled={busy || listings.length === 0} onClick={() => { if (listings.length) setSourceId(listings[0].id) }}><Copy size={24} /><strong>Dupliquer une annonce</strong><span>{listings.length ? 'Réutiliser des informations sûres' : 'Créez d’abord votre première annonce'}</span></button></div>{sourceId && <div className="host-duplicate-panel"><h2>Choisissez l’annonce source</h2><select value={sourceId} onChange={(event) => setSourceId(event.target.value)}>{listings.map((listing) => <option key={listing.id} value={listing.id}>{listing.title}</option>)}</select><p>Les réservations, messages, paiements, avis, calendriers externes et secrets ne sont jamais copiés.</p><div>{(['basics', 'amenities', 'description', 'photos', 'pricing', 'address'] as CopyField[]).map((field) => <label key={field}><input type="checkbox" checked={copy.includes(field)} onChange={() => setCopy((current) => current.includes(field) ? current.filter((item) => item !== field) : [...current, field])} /> {field}</label>)}</div><button type="button" className="button-dark" disabled={busy} onClick={() => void createDraft(true)}>Créer la copie <ArrowRight size={17} /></button></div>}<section className="host-drafts"><h2><FileText size={20} /> Vos brouillons</h2>{drafts.length === 0 ? <p>Aucun brouillon enregistré.</p> : drafts.map((draft) => <article key={draft.id}><strong>{draft.payload.title || draft.source_title || 'Nouvelle annonce'}</strong><small>Étape {Math.min(draft.step + 1, 5)} · mis à jour le {new Date(draft.updated_at).toLocaleDateString('fr-FR')}</small><div><button type="button" className="draft-action-button" disabled={busy} onClick={() => setActive(draft)}>Reprendre <ArrowRight size={15} /></button><button type="button" className="draft-action-button draft-action-danger" disabled={busy} onClick={() => { setError(''); setPendingDelete(draft) }}><Trash2 size={15} /> Supprimer</button></div></article>)}</section></section>{pendingDelete && <div className="draft-confirm-backdrop" onClick={() => { if (!busy) setPendingDelete(null) }}><section className="draft-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="draft-delete-title" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === 'Escape' && !busy) setPendingDelete(null); if (event.key === 'Tab') { const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')); const first = buttons[0]; const last = buttons[buttons.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() } } }}><h2 id="draft-delete-title">Supprimer ce brouillon ?</h2><p>Le brouillon « {pendingDelete.payload.title || pendingDelete.source_title || 'Nouvelle annonce'} » sera supprimé définitivement. Cette action est irréversible.</p>{error && <ErrorSnackbar>{error}</ErrorSnackbar>}<div className="draft-confirm-actions"><button type="button" className="draft-action-button" autoFocus disabled={busy} onClick={() => setPendingDelete(null)}>Annuler</button><button type="button" className="draft-action-button draft-action-danger" disabled={busy} onClick={() => void removeDraft(pendingDelete)}><Trash2 size={15} />{busy ? 'Suppression…' : 'Supprimer'}</button></div></section></div>}</main>
}
