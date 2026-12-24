import { useEffect, useState } from 'react'
import { apiRequest } from './api'

export default function ListingTypeSelect({ value, onChange, name = 'category' }: { value: string; onChange?: (value: string) => void; name?: string }) {
  const [types, setTypes] = useState<string[]>([])
  const [error, setError] = useState('')
  useEffect(() => { let cancelled = false; void apiRequest<{ types: { name: string; active: boolean }[] }>('/listing-types').then((data) => { if (!cancelled) setTypes(data.types.map((type) => type.name)) }).catch(() => { if (!cancelled) setError('Impossible de charger les types de logements.') }); return () => { cancelled = true } }, [])
  return <label>Catégorie / type de logement<select name={name} defaultValue={onChange ? undefined : value} value={onChange ? value : undefined} onChange={(event) => onChange?.(event.target.value)} required>{!value && <option value="">Sélectionnez un type</option>}{value && !types.includes(value) && <option value={value}>{value} (type actuel)</option>}{types.map((type) => <option key={type} value={type}>{type}</option>)}</select>{error && <small role="alert">{error}</small>}</label>
}
