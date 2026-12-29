import { confirmAction } from './ConfirmDialog'
import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState } from 'react'
import { ArrowRight, Home, Pencil, Pause, Play, Trash2 } from 'lucide-react'
import { apiRequest } from './api'
import { photoUrl, type Stay } from './data'
import HostListingEditor from './HostListingEditor'

type ManagedStay = Stay & { status: string; address: string; wifiNetwork: string; wifiPassword: string }

export default function ManageListings({ token, onClose, onCreate, admin = false }: { token: string; onClose: () => void; onCreate: () => void; admin?: boolean }) {
  const [listings, setListings] = useState<ManagedStay[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [editing, setEditing] = useState<ManagedStay | null>(null)
  const [search, setSearch] = useState('')

  const load = async () => {
    const data = await apiRequest<{ listings: ManagedStay[] }>(admin ? '/admin/listings' : '/host/listings', token)
    setListings(data.listings)
  }

  useEffect(() => {
    let active = true
    load().catch((reason) => { if (active) setError(reason instanceof Error ? reason.message : 'Chargement impossible.') }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [token])

  const change = async (listing: ManagedStay, action: 'pause' | 'resume' | 'delete') => {
    if (busy) return
    if (action === 'delete' && !(await confirmAction(`Supprimer l’annonce « ${listing.title} » ? Les réservations et historiques financiers seront conservés.`))) return
    setBusy(true); setError(''); setNotice('')
    try {
      await apiRequest(`${admin ? '/admin/listings' : '/host/listings'}/${listing.id}`, token, action === 'delete' ? { method: 'DELETE' } : { method: 'PATCH', body: JSON.stringify({ status: action === 'pause' ? 'paused' : 'published' }) })
      await load()
      setNotice(action === 'delete' ? 'Annonce archivée.' : action === 'pause' ? 'Annonce mise en pause.' : 'Annonce remise en ligne.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Opération impossible.') } finally { setBusy(false) }
  }

  if (editing) return <HostListingEditor token={token} listing={editing} admin={admin} onClose={() => { setEditing(null); setError('') }} onSaved={() => { void load(); setNotice('Annonce modifiée avec succès.') }} />

  const visibleListings = listings.filter((item) => `${item.title} ${item.location}`.toLocaleLowerCase('fr').includes(search.toLocaleLowerCase('fr')))
  return <div className="listing-wizard">
    <header className="listing-wizard-header"><span className="listing-wizard-brand"><Home size={25} /> Gérer les annonces</span><button className="wizard-exit" disabled={busy} onClick={onClose}>Retour au site</button></header>
    <main className="manage-listings-main">
      {error && <ErrorSnackbar>{error}</ErrorSnackbar>}{notice && <p className="manage-notice" role="status">{notice}</p>}
      <div className="manage-toolbar"><div><h1>Toutes les annonces</h1><p>{listings.length} logement{listings.length > 1 ? 's' : ''} · Espace superhôte</p></div><button className="button-dark" onClick={onCreate}>Créer une annonce <ArrowRight size={16} /></button></div>
      <input className="manage-search" type="search" aria-label="Rechercher une annonce" placeholder="Rechercher un logement ou une ville…" value={search} onChange={(event) => setSearch(event.target.value)} />
      {loading ? <p role="status">Chargement des annonces…</p> : <div className="manage-listings-grid">{visibleListings.map((listing) => <article className="manage-listing-card" key={listing.id}>
        <img src={photoUrl(listing.image, 600)} alt={listing.title} /><div className="manage-listing-copy"><span className={`manage-status ${listing.status === 'published' ? 'published' : ''}`}>{listing.status === 'published' ? 'En ligne' : listing.status === 'paused' ? 'En pause' : 'Masquée'}</span><h2>{listing.title}</h2><p>{listing.location}</p><p>Hôte : {listing.host}</p><strong>{listing.price.toLocaleString('fr-FR')} € / nuit</strong><div className="manage-actions"><button disabled={busy} onClick={() => { setEditing(listing); setError(''); setNotice('') }}><Pencil size={15} /> Modifier l’annonce</button>{admin ? <button disabled={busy} onClick={() => void change(listing, listing.status === 'published' ? 'pause' : 'resume')}>{listing.status === 'published' ? <Pause size={15} /> : <Play size={15} />}{listing.status === 'published' ? 'Mettre en pause' : 'Remettre en ligne'}</button> : <span className="pricing-muted">Publication réservée au superhôte</span>}<button className="manage-delete" disabled={busy} onClick={() => void change(listing, 'delete')}><Trash2 size={15} /> Archiver</button></div></div>
      </article>)}</div>}{!loading && !visibleListings.length && <p>Aucune annonce trouvée.</p>}
    </main>
  </div>
}
