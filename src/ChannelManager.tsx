import { confirmAction } from './ConfirmDialog'
import ErrorSnackbar from './ErrorSnackbar'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiBaseUrl, apiRequest } from './api'
import type { CalendarListing, CalendarReservation } from './Calendars'
import CalendarReservationDetails from './CalendarReservationDetails'
import { periodSegment } from './calendarGeometry'
import './calendar-channel.css'

type Platform = 'airbnb' | 'booking' | 'vrbo' | 'custom'
type Connection = { id: string; listing_id: string; platform: Platform; name: string; enabled: boolean; status: string; last_success_at: string | null; next_sync_at: string | null; last_error: string | null; event_count: number }
type Event = { id: string; listing_id: string; platform: Platform; check_in: string; check_out: string }
type Block = { id: string; listing_id: string; kind: string; check_in: string; check_out: string; note: string }
type Conflict = { id: string; listing_id: string; source_type: string; source_id: string; other_type: string; other_id: string; classification: 'possible_mirror' | 'direct_overlap'; status: string }
type Data = { capabilities: { syncEnabled: boolean }; connections: Connection[]; events: Event[]; blocks: Block[]; conflicts: Conflict[] }
type Period = { id: string; start: string; end: string; source: string; label: string; reservation?: CalendarReservation }
const labels: Record<Platform, string> = { airbnb: 'Airbnb', booking: 'Booking.com', vrbo: 'Abritel / Vrbo', custom: 'Autre iCal' }
const sourceLabels = { staycraft: 'StayCraft', ...labels, manual: 'Blocage' }
type Source = keyof typeof sourceLabels
const palette = [
  { name: 'Or', value: '#b9862b' }, { name: 'Vert', value: '#287752' },
  { name: 'Corail', value: '#c7553e' }, { name: 'Bleu', value: '#3269a6' },
  { name: 'Violet', value: '#7754a5' }, { name: 'Ardoise', value: '#59656e' },
  { name: 'Turquoise', value: '#167c83' }, { name: 'Rose', value: '#ff385c' },
] as const
const defaultColors: Record<Source, string> = { staycraft: '#b9862b', airbnb: '#ff385c', booking: '#3269a6', vrbo: '#7754a5', custom: '#167c83', manual: '#59656e' }
const colorStorageKey = 'staycraft.calendar.sourceColors.v1'
const loadColors = (): Record<Source, string> => {
  try {
    const saved = JSON.parse(localStorage.getItem(colorStorageKey) || '{}') as Record<string, string>
    return Object.fromEntries((Object.keys(defaultColors) as Source[]).map((source) => {
      const savedColor = saved[source] === '#af527d' || (source === 'airbnb' && saved[source] === '#c7553e') ? '#ff385c' : saved[source]
      return [source, palette.some(({ value }) => value === savedColor) ? savedColor : defaultColors[source]]
    })) as Record<Source, string>
  } catch { return defaultColors }
}
const dateOnly = (value: string) => value.slice(0, 10)
const dateLabel = (value: string | null) => value ? new Date(value).toLocaleString('fr-FR') : 'Jamais'
const today = () => new Date().toISOString().slice(0, 10)
const offsetDate = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

function ReservationIdentity({ reservation }: { reservation: CalendarReservation }) {
  const names = reservation.guestName.trim().split(/\s+/)
  const initials = `${names[0]?.[0] ?? '?'}${names.length > 1 ? names.at(-1)?.[0] ?? '' : ''}`.toLocaleUpperCase('fr-FR')
  return <>{reservation.guestAvatarUrl
    ? <img src={reservation.guestAvatarUrl} alt="" />
    : <span className="channel-period-initials" aria-hidden="true">{initials}</span>}
    <span className="channel-period-guest-name">{reservation.guestName}</span></>
}

export default function ChannelManager({ token, listings, selectedId, bookings, refreshRevision }: { token: string; listings: CalendarListing[]; selectedId: string; bookings: CalendarReservation[]; refreshRevision: number }) {
  const [data, setData] = useState<Data>({ capabilities: { syncEnabled: false }, connections: [], events: [], blocks: [], conflicts: [] })
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [platformFilter, setPlatformFilter] = useState('all')
  const [allListings, setAllListings] = useState(false)
  const [view, setView] = useState<'month' | 'week' | 'year'>('month')
  const [colors, setColors] = useState(loadColors)
  const [activePeriod, setActivePeriod] = useState<Period | null>(null)
  const [anchor, setAnchor] = useState(today())
  const [form, setForm] = useState<{ listingId: string; platform: Platform; name: string; url: string; enabled: boolean }>({ listingId: selectedId, platform: 'airbnb', name: '', url: '', enabled: true })
  const [editing, setEditing] = useState<string | null>(null)
  const [exportUrl, setExportUrl] = useState('')
  const [block, setBlock] = useState({ checkIn: '', checkOut: '', kind: 'manual', note: '' })
  const load = useCallback(async () => { try { setData(await apiRequest<Data>('/channel', token)); setError('') } catch (e) { setError(e instanceof Error ? e.message : 'Calendriers indisponibles.') } }, [token])
  useEffect(() => { void load() }, [load, refreshRevision])
  useEffect(() => { localStorage.setItem(colorStorageKey, JSON.stringify(colors)) }, [colors])
  useEffect(() => { setActivePeriod(null) }, [selectedId, allListings])
  useEffect(() => { if (selectedId) { setForm((old) => ({ ...old, listingId: selectedId })); setExportUrl('') } }, [selectedId])
  const run = async (action: () => Promise<unknown>, message: string) => {
    setBusy(true); setError(''); setNotice('')
    try { await action(); setNotice(message); await load(); return true } catch (e) { setError(e instanceof Error ? e.message : 'Opération impossible.'); return false } finally { setBusy(false) }
  }
  const connections = data.connections.filter((connection) => allListings || connection.listing_id === selectedId)
  const periods = useMemo<Period[]>(() => [
    ...bookings.filter((booking) => booking.status !== 'cancelled' && (allListings || booking.listingId === selectedId)).map((booking) => ({ id: booking.id, start: dateOnly(booking.checkIn), end: dateOnly(booking.checkOut), source: 'staycraft', label: `${allListings ? `${listings.find((listing) => listing.id === booking.listingId)?.title} · ` : ''}${booking.guestName}`, reservation: booking })),
    ...data.events.filter((event) => allListings || event.listing_id === selectedId).map((event) => ({ id: event.id, start: dateOnly(event.check_in), end: dateOnly(event.check_out), source: event.platform, label: `${allListings ? `${listings.find((item) => item.id === event.listing_id)?.title} · ` : ''}${labels[event.platform]}` })),
    ...data.blocks.filter((item) => allListings || item.listing_id === selectedId).map((item) => ({ id: item.id, start: dateOnly(item.check_in), end: dateOnly(item.check_out), source: 'manual', label: `${allListings ? `${listings.find((listing) => listing.id === item.listing_id)?.title} · ` : ''}${item.kind === 'maintenance' ? 'Maintenance' : 'Blocage'}` })),
  ].filter((period) => platformFilter === 'all' || period.source === platformFilter), [data, selectedId, platformFilter, allListings, listings, bookings])
  const anchorDate = new Date(`${anchor}T12:00:00`)
  const monthStart = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1)
  const start = view === 'week' ? offsetDate(anchor, -((anchorDate.getDay() + 6) % 7)) : offsetDate(`${monthStart.getFullYear()}-${String(monthStart.getMonth() + 1).padStart(2, '0')}-01`, -((monthStart.getDay() + 6) % 7))
  const days = Array.from({ length: view === 'week' ? 7 : 42 }, (_, index) => offsetDate(start, index))
  const conflicts = data.conflicts.filter((conflict) => (allListings || conflict.listing_id === selectedId) && conflict.status === 'open')
  const visibleDays = view === 'year' ? Array.from({ length: Math.round((Date.parse(`${anchorDate.getFullYear() + 1}-01-01T00:00:00Z`) - Date.parse(`${anchorDate.getFullYear()}-01-01T00:00:00Z`)) / 86_400_000) }, (_, index) => offsetDate(`${anchorDate.getFullYear()}-01-01`, index)) : days
  const occupied = visibleDays.filter((day) => periods.some((period) => period.start <= day && day < period.end)).length
  const rows = view === 'week' ? 1 : 6
  const segments = Array.from({ length: rows }, (_, row) => {
    const weekStart = days[row * 7]
    const candidates = periods.flatMap((period) => {
      const segment = periodSegment(period.start, period.end, weekStart)
      return segment ? [{ period, ...segment }] : []
    }).sort((a, b) => a.startCol - b.startCol || a.endCol - b.endCol || a.period.id.localeCompare(b.period.id))
    const lanes: number[] = []
    return candidates.map((candidate) => {
      let lane = lanes.findIndex((end) => end <= candidate.startCol)
      if (lane < 0) lane = lanes.length
      lanes[lane] = candidate.endCol
      return { ...candidate, lane, row }
    })
  }).flat()
  const rowHeights = Array.from({ length: rows }, (_, row) => Math.max(117, 65 + (Math.max(-1, ...segments.filter((segment) => segment.row === row).map((segment) => segment.lane)) + 1) * 32))
  const changePeriod = (direction: number) => {
    if (view === 'week') setAnchor(offsetDate(anchor, direction * 7))
    else if (view === 'year') setAnchor(`${anchorDate.getFullYear() + direction}-01-01`)
    else { const moved = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + direction, 1); setAnchor(`${moved.getFullYear()}-${String(moved.getMonth() + 1).padStart(2, '0')}-01`) }
  }
  const submitConnection = async (e: React.FormEvent) => {
    e.preventDefault()
    const success = await run(() => apiRequest(editing ? `/channel/connections/${editing}` : '/channel/connections', token, { method: editing ? 'PATCH' : 'POST', body: JSON.stringify(editing ? { platform: form.platform, name: form.name, enabled: form.enabled, ...(form.url ? { url: form.url } : {}) } : form) }), 'Connexion enregistrée.')
    if (success) { setEditing(null); setForm({ listingId: selectedId, platform: 'airbnb', name: '', url: '', enabled: true }) }
  }
  const renderDay = (day: string, compact = false) => {
    const dayPeriods = periods.filter((period) => period.start <= day && day < period.end)
    const listing = listings.find((item) => item.id === selectedId)
    return <div key={day} className={`channel-day ${day === today() ? 'today' : ''} ${compact ? 'compact' : ''}`}>
      <strong>{day.slice(8)}</strong>
      {!compact && listing && !allListings && <small className="channel-day-price">{listing.price} €</small>}
      {compact && dayPeriods.map((period) => <button key={`${period.source}-${period.id}`} type="button" className={`channel-event ${period.source}`} style={{ backgroundColor: colors[period.source as Source] }} title={`${period.label} : ${period.start} – ${period.end}`} aria-label={`${period.label}, du ${period.start} au ${period.end}`} onClick={() => setActivePeriod(period)}>{period.label}</button>)}
      {conflicts.some((conflict) => dayPeriods.some((period) => period.id === conflict.source_id || period.id === conflict.other_id)) && <small className="channel-conflict-marker">⚠ Conflit</small>}
    </div>
  }
  if (!selectedId) return null
  return <section className="channel-manager">
    <header className="channel-heading"><div><span className="results-kicker">CALENDRIER DES RÉSERVATIONS</span><h2>{allListings ? 'Tous les logements' : listings.find((listing) => listing.id === selectedId)?.title}</h2><p>{connections.length} connexion(s) · {periods.length} période(s) · {conflicts.length} conflit(s)</p></div><div className="channel-actions"><button onClick={() => setAllListings((value) => !value)} aria-pressed={allListings}>{allListings ? 'Logement sélectionné' : 'Tous les logements'}</button><button onClick={() => setAnchor(today())}>Aujourd’hui</button><button onClick={() => changePeriod(-1)} aria-label="Période précédente">‹</button><strong>{view === 'year' ? anchorDate.getFullYear() : anchorDate.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}</strong><button onClick={() => changePeriod(1)} aria-label="Période suivante">›</button><button onClick={() => setView('month')} aria-pressed={view === 'month'}>Mois</button><button onClick={() => setView('week')} aria-pressed={view === 'week'}>Semaine</button><button onClick={() => setView('year')} aria-pressed={view === 'year'}>Année</button></div></header>
    {error && <ErrorSnackbar>{error}</ErrorSnackbar>}{notice && <p role="status" className="channel-notice">{notice}</p>}
    {!data.capabilities.syncEnabled && <p className="channel-warning-banner" role="status">La synchronisation iCal externe est désactivée sur ce serveur. Vous pouvez consulter les données et préparer les connexions, mais aucun import ne peut être exécuté.</p>}
    <div className="channel-metrics"><label>Source <select value={platformFilter} onChange={(e) => setPlatformFilter(e.target.value)}><option value="all">Toutes</option><option value="staycraft">StayCraft</option>{(Object.keys(labels) as Platform[]).map((platform) => <option value={platform} key={platform}>{labels[platform]}</option>)}<option value="manual">Blocages</option></select></label><span>{visibleDays.length - occupied} nuits libres · {occupied} occupées · {Math.round(occupied / visibleDays.length * 100)} % d’indisponibilité</span></div>
    <div className="channel-workspace"><div className="channel-calendar">{view === 'year' ? <div className="channel-year">{Array.from({ length: 12 }, (_, month) => { const first = `${anchorDate.getFullYear()}-${String(month + 1).padStart(2, '0')}-01`; const firstDay = new Date(`${first}T12:00:00`); const gridStart = offsetDate(first, -((firstDay.getDay() + 6) % 7)); return <section className="channel-mini-month" key={first}><h3>{firstDay.toLocaleDateString('fr-FR', { month: 'long' })}</h3><div className="channel-weekdays">{['L', 'M', 'M', 'J', 'V', 'S', 'D'].map((label, index) => <span key={index}>{label}</span>)}</div><div className="channel-days">{Array.from({ length: 42 }, (_, day) => renderDay(offsetDate(gridStart, day), true))}</div></section> })}</div> : <><div className="channel-weekdays">{['Lun.', 'Mar.', 'Mer.', 'Jeu.', 'Ven.', 'Sam.', 'Dim.'].map((day) => <span key={day}>{day}</span>)}</div><div className="channel-days channel-main-days" style={{ gridTemplateRows: rowHeights.map((height) => `${height}px`).join(' ') }}>{days.map((day) => renderDay(day))}<div className="channel-period-layer">{segments.map(({ period, startCol, endCol, lane, row, roundStart, roundEnd }) => <button key={`${period.id}-${row}`} type="button" className={`channel-period-block ${roundStart ? "round-start" : ""} ${roundEnd ? "round-end" : ""}`} style={{ left: `${startCol / 7 * 100}%`, width: `${(endCol - startCol) / 7 * 100}%`, top: `${rowHeights.slice(0, row).reduce((sum, height) => sum + height, 0) + 58 + lane * 32}px`, backgroundColor: colors[period.source as Source] }} title={`${period.label} : ${period.start} – ${period.end}`} aria-label={`${period.label}, du ${period.start} au ${period.end}`} onClick={() => setActivePeriod(period)}>{period.reservation ? ((roundStart || (row === 0 && period.start < days[0])) && <ReservationIdentity reservation={period.reservation} />) : period.label}</button>)}</div></div></>}</div>{activePeriod?.reservation ? <CalendarReservationDetails reservation={activePeriod.reservation} listing={listings.find((item) => item.id === activePeriod.reservation?.listingId) ?? listings[0]} onClose={() => setActivePeriod(null)} /> : activePeriod && <aside className="host-calendar-details"><button className="host-calendar-details-close" onClick={() => setActivePeriod(null)} aria-label="Fermer">×</button><div className="host-calendar-details-hero"><h2>{activePeriod.label}</h2><p>{sourceLabels[activePeriod.source as Source]}</p><small>{activePeriod.start} – {activePeriod.end} (départ exclusif)</small></div><section className="host-calendar-detail-card"><strong>Indisponibilité</strong><span>Cette période provient d’un calendrier externe ou d’un blocage manuel ; elle ne constitue pas une réservation payée dans StayCraft.</span></section></aside>}</div>
    <div className="channel-legend">{(Object.keys(sourceLabels) as Source[]).map((source) => <label key={source}><span className="channel-swatch" style={{ backgroundColor: colors[source] }} />{sourceLabels[source]}<select aria-label={`Couleur ${sourceLabels[source]}`} value={colors[source]} onChange={(e) => setColors((current) => ({ ...current, [source]: e.target.value }))}>{palette.map((color) => <option key={color.value} value={color.value}>{color.name}</option>)}</select></label>)}<span className="conflict">⚠ Conflit</span></div>
    <section className="channel-card"><h3>Connexions iCal</h3><p>Une période importée n’est ni une réservation payante ni un revenu confirmé.</p>{connections.map((connection) => <article className="channel-connection" key={connection.id}><div><strong>{allListings ? `${listings.find((listing) => listing.id === connection.listing_id)?.title} · ` : ''}{labels[connection.platform]} · {connection.name}</strong><small>{connection.enabled ? connection.status : 'Désactivé'} · {connection.event_count} période(s)</small><small>Dernière réussite : {dateLabel(connection.last_success_at)} · Prochaine : {dateLabel(connection.next_sync_at)}</small>{connection.last_error && <ErrorSnackbar>{connection.last_error}</ErrorSnackbar>}</div><div className="channel-actions"><button disabled={busy || !connection.enabled || !data.capabilities.syncEnabled} onClick={() => void run(() => apiRequest(`/channel/connections/${connection.id}/sync`, token, { method: 'POST' }), 'Synchronisation terminée.')}>Synchroniser</button><button onClick={() => { setEditing(connection.id); setForm({ listingId: connection.listing_id, platform: connection.platform, name: connection.name, url: '', enabled: connection.enabled }) }}>Modifier</button><button disabled={busy} onClick={() => void run(() => apiRequest(`/channel/connections/${connection.id}`, token, { method: 'PATCH', body: JSON.stringify({ enabled: !connection.enabled }) }), 'État modifié.')}>{connection.enabled ? 'Désactiver' : 'Activer'}</button><button disabled={busy} onClick={async () => { if ((await confirmAction('Supprimer ce calendrier et ses périodes importées ?'))) void run(() => apiRequest(`/channel/connections/${connection.id}`, token, { method: 'DELETE' }), 'Connexion supprimée.') }}>Supprimer</button></div></article>)}
      <form className="channel-form" onSubmit={(e) => void submitConnection(e)}><h4>{editing ? 'Modifier le calendrier' : 'Ajouter un calendrier'}</h4><label>Logement <select value={form.listingId} disabled={Boolean(editing)} onChange={(e) => setForm({ ...form, listingId: e.target.value })}>{listings.map((listing) => <option key={listing.id} value={listing.id}>{listing.title}</option>)}</select></label><label>Plateforme <select value={form.platform} onChange={(e) => setForm({ ...form, platform: e.target.value as Platform })}>{(Object.keys(labels) as Platform[]).map((platform) => <option key={platform} value={platform}>{labels[platform]}</option>)}</select></label><label>Nom <input required value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label><label>URL HTTPS iCal {editing && '(vide : conserver)'} <input type="url" required={!editing} value={form.url} autoComplete="off" onChange={(e) => setForm({ ...form, url: e.target.value })} /></label><label><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> Active</label><div className="channel-actions"><button type="button" disabled={busy || !form.url || !data.capabilities.syncEnabled} onClick={() => void run(() => apiRequest('/channel/connections/test', token, { method: 'POST', body: JSON.stringify({ listingId: form.listingId, url: form.url }) }), 'Calendrier valide.')}>Tester</button><button className="button-dark" disabled={busy} type="submit">Enregistrer</button>{editing && <button type="button" onClick={() => setEditing(null)}>Annuler</button>}</div></form>
    </section>
    <section className="channel-card"><h3>Export et blocages</h3><p>Le lien d’export est secret ; le renouvellement révoque le précédent. Les événements importés ne sont jamais réexportés.</p><div className="channel-actions"><button disabled={busy} onClick={() => void run(async () => { const result = await apiRequest<{ path: string }>(`/channel/listings/${selectedId}/export-token`, token, { method: 'POST' }); setExportUrl(new URL(result.path, apiBaseUrl || window.location.origin).href) }, 'Nouveau lien créé.')}>Générer / régénérer le lien</button><button disabled={!exportUrl} onClick={() => void navigator.clipboard.writeText(exportUrl)}>Copier le lien</button><button disabled={busy} onClick={async () => { if ((await confirmAction('Révoquer le lien d’export ?'))) void run(async () => { await apiRequest(`/channel/listings/${selectedId}/export-token`, token, { method: 'DELETE' }); setExportUrl('') }, 'Lien révoqué.') }}>Révoquer</button></div>{exportUrl && <output className="channel-export-url">Lien affiché une seule fois : {exportUrl}</output>}
      <form className="channel-form" onSubmit={(e) => { e.preventDefault(); void run(() => apiRequest('/channel/blocks', token, { method: 'POST', body: JSON.stringify({ listingId: selectedId, ...block }) }), 'Période bloquée.') }}><h4>Bloquer une période</h4><label>Arrivée <input type="date" required value={block.checkIn} onChange={(e) => setBlock({ ...block, checkIn: e.target.value })} /></label><label>Départ exclusif <input type="date" required value={block.checkOut} onChange={(e) => setBlock({ ...block, checkOut: e.target.value })} /></label><label>Type <select value={block.kind} onChange={(e) => setBlock({ ...block, kind: e.target.value })}><option value="manual">Blocage</option><option value="maintenance">Maintenance</option></select></label><label>Note <input value={block.note} maxLength={500} onChange={(e) => setBlock({ ...block, note: e.target.value })} /></label><button className="button-dark" disabled={busy} type="submit">Bloquer</button></form>{data.blocks.filter((item) => item.listing_id === selectedId).map((item) => <div className="channel-block" key={item.id}><span>{item.kind} · {dateOnly(item.check_in)} – {dateOnly(item.check_out)} · {item.note}</span><button disabled={busy} onClick={async () => { if ((await confirmAction('Supprimer ce blocage ?'))) void run(() => apiRequest(`/channel/blocks/${item.id}`, token, { method: 'DELETE' }), 'Blocage supprimé.') }}>Supprimer</button></div>)}
    </section>
    <section className="channel-card"><h3>⚠ Conflits ({conflicts.length})</h3>{conflicts.map((conflict) => <div className="channel-block" key={conflict.id}><span>{conflict.classification === 'possible_mirror' ? 'Chevauchement à vérifier (copie possible)' : 'Chevauchement direct'} · {conflict.source_type} / {conflict.other_type}</span><button disabled={busy} onClick={() => { const note = window.prompt('Note de résolution obligatoire :'); if (note?.trim()) void run(() => apiRequest(`/channel/conflicts/${conflict.id}`, token, { method: 'PATCH', body: JSON.stringify({ status: 'resolved', note: note.trim() }) }), 'Conflit traité.') }}>Traiter</button></div>)}{!conflicts.length && <p>Aucun conflit ouvert.</p>}</section>
    <section className="channel-card"><h3>Connecter les plateformes</h3><ol><li>Copiez le lien iCal d’Airbnb, Booking.com ou Abritel.</li><li>Ajoutez-le ici, testez puis synchronisez.</li><li>Importez le lien d’export StayCraft dans chaque plateforme externe.</li></ol><p>Pour synchroniser Airbnb et Booking.com entre eux, connectez aussi leurs calendriers directement. iCal peut avoir des retards ; contrôlez les conflits.</p></section>
  </section>
}
