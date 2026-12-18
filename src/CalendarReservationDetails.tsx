import type { CalendarListing, CalendarReservation } from './Calendars'

const dateLabel = (value: string) => new Date(`${value.slice(0, 10)}T12:00:00`).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })

export default function CalendarReservationDetails({ reservation, listing, onClose }: { reservation: CalendarReservation; listing: CalendarListing; onClose: () => void }) {
  const nights = Math.round((Date.parse(`${reservation.checkOut.slice(0, 10)}T00:00:00Z`) - Date.parse(`${reservation.checkIn.slice(0, 10)}T00:00:00Z`)) / 86_400_000)
  return <aside className="host-calendar-details" aria-label="Détails de la réservation">
    <button className="host-calendar-details-close" onClick={onClose} aria-label="Fermer">×</button>
    <div className="host-calendar-details-hero"><span className="host-calendar-details-avatar">{reservation.guestAvatarUrl ? <img src={reservation.guestAvatarUrl} alt="" /> : reservation.guestName.slice(0, 1).toUpperCase()}</span><h2>Réservé par {reservation.guestName}</h2><p>{nights} nuit{nights > 1 ? 's' : ''} · {reservation.status}</p><small>{listing.title} · {listing.location}</small></div>
    <section className="host-calendar-detail-card"><strong>Arrivée</strong><span>{dateLabel(reservation.checkIn)}</span><i /><strong>Départ</strong><span>{dateLabel(reservation.checkOut)}</span></section>
    <section className="host-calendar-detail-card"><h3>Voyageur</h3><div className="host-calendar-guest"><span className="host-calendar-guest-avatar">{reservation.guestAvatarUrl ? <img src={reservation.guestAvatarUrl} alt="" /> : reservation.guestName.slice(0, 1).toUpperCase()}</span><strong>{reservation.guestName}</strong></div></section>
    <section className="host-calendar-detail-card"><h3>Hôte</h3><div className="host-calendar-guest"><span className="host-calendar-host-avatar">{listing.hostAvatarUrl ? <img src={listing.hostAvatarUrl} alt="" /> : 'H'}</span><strong>{listing.host}</strong></div></section>
    <section className="host-calendar-detail-card host-calendar-total"><strong>{reservation.total.toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' })}</strong><span>Total du séjour</span></section>
  </aside>
}
