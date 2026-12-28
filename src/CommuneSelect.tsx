import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState } from 'react'
import { apiRequest } from './api'

export type Commune = { name: string; code: string; department: string; region: string; country: string; postalCodes: string[] }
export default function CommuneSelect({ token, value, code, name, onChange }: { token: string; value: string; code: string; name: string; onChange: (commune: Commune) => void }) {
  const [communes,setCommunes]=useState<Commune[]>([])
  const [error,setError]=useState('')
  useEffect(()=>{let active=true;void apiRequest<{communes:Commune[]}>('/geography/communes',token).then((data)=>{if(active)setCommunes(data.communes)}).catch(()=>{if(active)setError('Référentiel géographique indisponible.')});return()=>{active=false}},[token])
  const selected=communes.find((item)=>item.name===value)
  return <><label>Commune fiscale<select name={name} required value={selected?.code||''} onChange={(event)=>{const item=communes.find((row)=>row.code===event.target.value);if(item)onChange(item)}}><option value="">{value?`${value} — sélectionner la commune officielle`:'Sélectionner une commune'}</option>{communes.map((item)=><option key={item.code} value={item.code}>{item.name} ({item.code})</option>)}</select></label><label>Code INSEE officiel<input name={`${name}-insee`} readOnly value={code} placeholder="Renseigné depuis la commune" /></label>{selected&&<p className="pricing-muted">France · département {selected.department} · codes postaux : {selected.postalCodes.join(', ')}. Le code INSEE est distinct du code postal.</p>}{error&&<ErrorSnackbar>{error}</ErrorSnackbar>}</>
}
