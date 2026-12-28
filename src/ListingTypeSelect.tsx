import ErrorSnackbar from './ErrorSnackbar'
import { useEffect, useState } from 'react'
import { apiRequest } from './api'

export default function ListingTypeSelect({ value, onChange, name = 'category' }: { value: string; onChange?: (value: string) => void; name?: string }) {
  const [types, setTypes] = useState<string[]>([])
  const [error, setError] = useState('')
  const [selectedValue, setSelectedValue] = useState(value)
  useEffect(() => { setSelectedValue(value) }, [value])
  useEffect(() => { let cancelled = false; void apiRequest<{ types: { name: string; active: boolean }[] }>('/listing-types').then((data) => { if (!cancelled) setTypes(data.types.map((type) => type.name)) }).catch(() => { if (!cancelled) setError('Impossible de charger les types de logements.') }); return () => { cancelled = true } }, [])
  const currentValue = onChange ? value : selectedValue
  return <label>Catégorie / type de logement<select name={name} value={currentValue} onChange={(event) => { setSelectedValue(event.target.value); onChange?.(event.target.value) }} required>{!currentValue && <option value="">Sélectionnez un type</option>}{currentValue && !types.includes(currentValue) && <option value={currentValue}>{currentValue}</option>}{types.map((type) => <option key={type} value={type}>{type}</option>)}</select>{error && <ErrorSnackbar>{error}</ErrorSnackbar>}</label>
}
