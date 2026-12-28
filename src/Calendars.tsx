import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState } from 'react'
import { ArrowLeft, Home, RefreshCw } from 'lucide-react'
import { apiRequest } from './api'
import { photoUrl, type Stay } from './data'
import ChannelManager from './ChannelManager'

export type CalendarReservation = { id: string; listingId: string; guestName: string; guestAvatarUrl?: string | null; checkIn: string; checkOut: string; status: string; total: number }
export type CalendarListing = Stay & { status?: string }

export default function Calendars({ token, onClose }: { token: string; onClose: () => void }) {
  const [listings, setListings] = useState<CalendarListing[]>([])
  const [reservations, setReservations] = useState<CalendarReservation[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refreshRevision, setRefreshRevision] = useState(0)
  const load = async () => {
    setLoading(true); setError('')
    try {
      const data = await apiRequest<{ listings: CalendarListing[]; reservations: CalendarReservation[] }>('/calendars', token)
      setListings(data.listings)
      setReservations(data.reservations)
      setRefreshRevision((revision) => revision + 1)
      setSelectedId((current) => data.listings.some((listing) => listing.id === current) ? current : data.listings[0]?.id || '')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Impossible de charger les calendriers.')
      setListings([]); setReservations([]); setSelectedId('')
    } finally { setLoading(false) }
  }
  useEffect(() => { void load() }, [token])
  const selected = listings.find((listing) => listing.id === selectedId) ?? listings[0]

  return <div className="host-calendar-page">
    <header className="host-calendar-header"><button className="wizard-exit" onClick={onClose}><ArrowLeft size={16} /> Retour au site</button><div><span className="results-kicker">ESPACE HÔTE</span><h1>Calendriers</h1></div><button className="host-calendar-refresh" onClick={() => void load()} disabled={loading}><RefreshCw size={16} /> Actualiser</button></header>
    <main className="host-calendar-main">
      <aside className="host-calendar-sidebar"><div className="host-calendar-sidebar-title"><div><span className="results-kicker">VOS LOGEMENTS</span><h2>Choisir un logement</h2></div><Home size={20} /></div>
        {loading && <p>Chargement…</p>}
        {listings.map((listing) => <button className={`host-calendar-listing ${listing.id === selected?.id ? 'selected' : ''}`} key={listing.id} onClick={() => setSelectedId(listing.id)}><img src={photoUrl(listing.image, 180)} alt="" /><span><strong>{listing.title}</strong><small>{listing.location}</small></span><i>{listing.status === 'paused' ? 'En pause' : 'En ligne'}</i></button>)}
        {!loading && !listings.length && !error && <p>Aucun logement disponible.</p>}
        {!loading && error && <ErrorSnackbar>Chargement impossible. Réessayez avec « Actualiser ».</ErrorSnackbar>}
      </aside>
      <section className="host-calendar-content">
        {error && <ErrorSnackbar>{error}</ErrorSnackbar>}
        {selected ? <ChannelManager token={token} listings={listings} selectedId={selected.id} bookings={reservations} refreshRevision={refreshRevision} /> : <div className="empty-state"><span className="empty-icon">⌂</span><h3>{error ? 'Calendrier indisponible' : 'Sélectionnez un logement'}</h3><p>{error ? 'Actualisez pour réessayer.' : 'Choisissez une annonce pour afficher ses disponibilités.'}</p></div>}
      </section>
    </main>
  </div>
}
