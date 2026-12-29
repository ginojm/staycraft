import ErrorSnackbar from './ErrorSnackbar'
import ListingTypeSelect from './ListingTypeSelect'
import { useEffect, useState, type ComponentType, type FormEvent } from 'react'
import { ArrowLeft, Baby, BedDouble, BriefcaseBusiness, Car, Check, Coffee, DoorOpen, Dumbbell, Flame, Image, MapPin, Plus, Settings2, Shirt, Snowflake, Sparkles, Tv, Utensils, Waves, WashingMachine, Wifi, X } from 'lucide-react'
import { apiRequest } from './api'
import { photoUrl, type Stay } from './data'
import HostPricing from './HostPricing'
import ListingTaxes from './ListingTaxes'

type HostManagedStay = Stay & { status?: string; address?: string; wifiNetwork?: string; wifiPassword?: string }
type HostOption = { id: string; name: string; email: string; role: string }
type Section = 'details' | 'location' | 'amenities' | 'pricing' | 'taxes'
type Amenity = { name: string; category: string; description?: string; icon: ComponentType<{ size?: number }> }

const amenityCatalog: Amenity[] = [
  { name: 'Bouilloire électrique', category: 'Cuisine', icon: Coffee }, { name: 'Café', category: 'Cuisine', icon: Coffee }, { name: 'Cafetière', category: 'Cuisine', icon: Coffee }, { name: 'Lave-vaisselle', category: 'Cuisine', icon: Utensils }, { name: 'Cuisine équipée', category: 'Cuisine', icon: Utensils },
  { name: 'Climatisation', category: 'Confort', icon: Snowflake }, { name: 'Chauffage', category: 'Confort', icon: Flame }, { name: 'Wi-Fi', category: 'Confort', icon: Wifi }, { name: 'Wifi', category: 'Confort', icon: Wifi }, { name: 'Télévision', category: 'Confort', icon: Tv }, { name: 'Lave-linge', category: 'Confort', icon: WashingMachine },
  { name: 'Cintres', category: 'Chambre et literie', icon: Shirt }, { name: 'Literie', category: 'Chambre et literie', icon: BedDouble }, { name: 'Lit bébé', category: 'Famille', icon: Baby }, { name: 'Parking gratuit', category: 'Extérieur', icon: Car }, { name: 'Parking privé', category: 'Extérieur', icon: Car }, { name: 'Piscine', category: 'Extérieur', icon: Waves }, { name: 'Terrasse', category: 'Extérieur', icon: DoorOpen }, { name: 'Détecteur de fumée', category: 'Sécurité', icon: Flame }, { name: 'Espace de travail', category: 'Télétravail', icon: BriefcaseBusiness }, { name: 'Salle de sport', category: 'Bien-être', icon: Dumbbell },
]

export default function HostListingEditor({ token, listing, onClose, onSaved, admin = false }: { token: string; listing: HostManagedStay; onClose: () => void; onSaved: () => void; admin?: boolean }) {
  const [section, setSection] = useState<Section>('details')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [hosts, setHosts] = useState<HostOption[]>([])
  const [hostsLoading,setHostsLoading]=useState(false)
  const [hostsError,setHostsError]=useState('')
  const [hostsReload,setHostsReload]=useState(0)
  const [assignedHostId, setAssignedHostId] = useState(listing.hostId)
  const [hostModalOpen, setHostModalOpen] = useState(false)
  const [amenityEditorOpen, setAmenityEditorOpen] = useState(false)
  const [amenityDraft, setAmenityDraft] = useState<string[]>(listing.amenities)
  const [customAmenity, setCustomAmenity] = useState('')
  const availableAmenities = [...amenityCatalog, ...listing.amenities.filter((name) => !amenityCatalog.some((item) => item.name === name)).map((name) => ({ name, category: 'Déjà présents', description: 'Équipement déjà enregistré sur cette annonce.', icon: Settings2 }))]
  const categories = [...new Set(availableAmenities.map((item) => item.category))]
  useEffect(() => {
    if(!admin||!hostModalOpen)return
    let active=true
    setHostsLoading(true);setHostsError('')
    void apiRequest<{hosts:HostOption[]}>('/admin/hosts',token)
      .then(data=>{if(active)setHosts(data.hosts)})
      .catch(reason=>{if(active){setHosts([]);setHostsError(reason instanceof Error?reason.message:'Chargement des hôtes impossible.')}})
      .finally(()=>{if(active)setHostsLoading(false)})
    return()=>{active=false}
  },[admin,token,hostModalOpen,hostsReload])
  const assignHost = async () => { setBusy(true); setError(''); setNotice(''); try { await apiRequest(`/admin/listings/${listing.id}`, token, { method: 'PATCH', body: JSON.stringify({ hostId: assignedHostId }) }); setHostModalOpen(false); setNotice('Hôte du logement modifié.'); onSaved() } catch (reason) { setAssignedHostId(listing.hostId); setError(reason instanceof Error ? reason.message : 'Modification de l’hôte impossible.') } finally { setBusy(false) } }
  const assignedHost = hosts.find((host) => host.id === assignedHostId)
  const selected = amenityDraft.map((name) => availableAmenities.find((item) => item.name === name) || { name, category: 'Personnalisé', description: undefined, icon: Settings2 })

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setBusy(true); setError(''); setNotice('')
    const form = new FormData(event.currentTarget)
    const payload = section === 'details'
      ? { title: form.get('title'), description: form.get('description'), category: form.get('category'), image: form.get('image') }
      : section === 'location' ? { location: form.get('location'), address: form.get('address'), wifiNetwork: form.get('wifiNetwork'), wifiPassword: form.get('wifiPassword') } : { amenities: amenityDraft }
    try { await apiRequest(`${admin ? '/admin/listings' : '/host/listings'}/${listing.id}`, token, { method: 'PATCH', body: JSON.stringify(payload) }); setNotice('Section enregistrée.'); setAmenityEditorOpen(false); onSaved() }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Enregistrement impossible.') }
    finally { setBusy(false) }
  }
  const toggleAmenity = (name: string) => setAmenityDraft((current) => current.includes(name) ? current.filter((item) => item !== name) : [...current, name])
  const addCustomAmenity = () => { const name = customAmenity.trim(); if (name && !amenityDraft.includes(name)) setAmenityDraft((current) => [...current, name]); setCustomAmenity('') }
  const header = <header className="listing-editor-header"><button className="text-button" onClick={onClose}><ArrowLeft size={16} /> Gérer les annonces</button><div><span className="pricing-eyebrow">ÉDITEUR D’ANNONCE</span><h1>{listing.title}</h1></div><span className={`manage-status ${listing.status === 'published' ? 'published' : ''}`}>{listing.status === 'published' ? 'En ligne' : listing.status || 'Brouillon'}</span></header>
  const navigation = <nav className="listing-editor-sidebar" aria-label="Sections de l’annonce">{[['details', Image, 'Photos et présentation'], ['location', MapPin, 'Localisation et accès'], ['amenities', Settings2, 'Équipements'], ['pricing', Sparkles, 'Tarifs et prestations'], ['taxes', Settings2, 'Taxes']].map(([key, Icon, label]) => <button key={String(key)} className={section === key ? 'active' : ''} onClick={() => setSection(key as Section)}><Icon size={17} />{String(label)}</button>)}</nav>
  if (section === 'taxes') return <main className="listing-editor">{header}<div className="listing-editor-layout">{navigation}<section className="listing-editor-content"><ListingTaxes token={token} listingId={listing.id} admin={admin} /></section></div></main>
  if (section === 'pricing') return <main className="listing-editor">{header}<div className="listing-editor-layout">{navigation}<section className="listing-editor-content"><HostPricing embedded canManageSharedCatalog={admin} token={token} listingId={listing.id} title={listing.title} basePrice={listing.price} cleaningFee={listing.cleaningFee} onClose={() => setSection('details')} /></section></div></main>
  return <main className="listing-editor"><form id="equipment-save-form" onSubmit={save} hidden />{header}<div className="listing-editor-layout">{navigation}<section className="listing-editor-content"><div className="listing-editor-preview"><img src={photoUrl(listing.image, 640)} alt={listing.title} /><div><strong>{listing.title}</strong><span>{listing.location}</span><small>{listing.price.toLocaleString('fr-FR')} € / nuit</small></div><div className="admin-host-reference"><span>Hôte référencé</span><strong>{assignedHost?.name || listing.host || '—'}</strong>{admin && <button type="button" className="text-button" disabled={busy} onClick={() => setHostModalOpen(true)}>Modifier l’hôte</button>}</div>{hostModalOpen && <div className="host-assignment-modal" role="dialog" aria-modal="true" aria-labelledby="host-assignment-title"><div className="host-assignment-modal-card"><header><div><span className="pricing-eyebrow">AFFECTATION DU LOGEMENT</span><h2 id="host-assignment-title">Modifier l’hôte</h2></div><button type="button" className="text-button" onClick={() => setHostModalOpen(false)} aria-label="Fermer"><X size={19} /></button></header><p className="pricing-muted">Sélectionnez un hôte ou un utilisateur enregistré.</p>{hostsError&&<><ErrorSnackbar>{hostsError}</ErrorSnackbar><p role="status">La liste n’a pas pu être chargée.</p></>}{hostsLoading&&<p role="status">Chargement des utilisateurs…</p>}{!hostsLoading&&!hostsError&&!hosts.length&&<p role="status">Aucun utilisateur éligible. Seuls les comptes actifs avec une adresse e-mail vérifiée peuvent être affectés à un logement.</p>}{!hostsLoading&&(hostsError||!hosts.length)&&<button type="button" className="text-button" onClick={()=>setHostsReload(value=>value+1)}>Réessayer</button>}<label>Hôte<select name="assigned-host" aria-busy={hostsLoading} value={assignedHostId} disabled={busy || hostsLoading || !hosts.length} onChange={(event) => setAssignedHostId(event.target.value)}><option value="">Sélectionner un utilisateur</option>{hosts.map((host) => <option key={host.id} value={host.id}>{host.name} · {host.email} ({host.role})</option>)}</select></label><div className="host-assignment-modal-actions"><button type="button" className="text-button" disabled={busy} onClick={() => setHostModalOpen(false)}>Annuler</button><button type="button" className="button-dark" disabled={busy || hostsLoading || !!hostsError || !hosts.some(host=>host.id===assignedHostId)} onClick={() => void assignHost()}>Enregistrer</button></div></div></div>}</div>{error && <ErrorSnackbar>{error}</ErrorSnackbar>}{notice && <p className="manage-notice" role="status"><Check size={15} /> {notice}</p>}
    {section === 'amenities' ? <section className="equipment-module" aria-labelledby="equipment-title"><header className="equipment-heading"><div><h2 id="equipment-title">Équipements</h2><p>Vous avez ajouté ces équipements à votre annonce.</p></div><div className="equipment-actions"><button className="equipment-edit-button" onClick={() => setAmenityEditorOpen(true)}>Modifier</button><button className="equipment-add-button" aria-label="Ajouter un équipement" onClick={() => setAmenityEditorOpen(true)}><Plus size={22} /></button></div></header><div className="equipment-list">{selected.length ? selected.map(({ name, description, icon: Icon }) => <article className="equipment-row" key={name}><Icon size={25} /><div><strong>{name}</strong>{description && <p>{description}</p>}</div></article>) : <p className="pricing-muted">Aucun équipement n’est encore ajouté.</p>}</div><button className="button-dark equipment-save-button" disabled={busy} onClick={() => void document.querySelector<HTMLFormElement>('#equipment-save-form')?.requestSubmit()}>{busy ? 'Enregistrement…' : 'Enregistrer les équipements'}</button>{amenityEditorOpen && <div className="equipment-picker" role="dialog" aria-modal="true"><div className="equipment-picker-card"><header><h3>Ajouter des équipements</h3><button className="text-button" aria-label="Fermer" onClick={() => setAmenityEditorOpen(false)}><X size={19} /></button></header>{categories.map((category) => <fieldset key={category}><legend>{category}</legend><div className="equipment-choice-grid">{availableAmenities.filter((item) => item.category === category).map(({ name, icon: Icon }) => <label key={name} className={amenityDraft.includes(name) ? 'selected' : ''}><input type="checkbox" checked={amenityDraft.includes(name)} onChange={() => toggleAmenity(name)} /><Icon size={18} /><span>{name}</span></label>)}</div></fieldset>)}<div className="equipment-custom"><input value={customAmenity} onChange={(event) => setCustomAmenity(event.target.value)} placeholder="Ajouter un équipement personnalisé" maxLength={80} /><button className="text-button" onClick={addCustomAmenity}>Ajouter</button></div><button className="button-dark" onClick={() => setAmenityEditorOpen(false)}>Terminer</button></div></div>}</section> : <form onSubmit={save} className="listing-editor-form">{section === 'details' && <><h2>Photos et présentation</h2><p className="pricing-muted">Modifiez indépendamment les informations visibles sur la fiche voyageur.</p><label>Titre<input name="title" defaultValue={listing.title} minLength={3} maxLength={120} required /></label><label>Photo principale (URL)<input name="image" type="url" defaultValue={listing.image} required /></label><ListingTypeSelect value={listing.category} /><label>Description<textarea name="description" defaultValue={listing.description} minLength={10} maxLength={5000} rows={7} required /></label></>}{section === 'location' && <><h2>Localisation et accès</h2><label>Ville et pays<input name="location" defaultValue={listing.location} required /></label><label>Adresse privée<input name="address" defaultValue={listing.address || ''} maxLength={500} /></label><label>Réseau Wi-Fi<input name="wifiNetwork" defaultValue={listing.wifiNetwork || ''} /></label><label>Mot de passe Wi-Fi<input name="wifiPassword" type="password" defaultValue={listing.wifiPassword || ''} autoComplete="new-password" /></label></>}<button className="button-dark" disabled={busy}>{busy ? 'Enregistrement…' : 'Enregistrer cette section'}</button></form>}
  </section></div></main>
}
