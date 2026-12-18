export const copyableListingFields = ['basics', 'capacity', 'amenities', 'description', 'photos', 'rules', 'pricing', 'availability', 'address']

export function slugifyListingTitle(value) {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'annonce'
}

export function copyListingData(source, selected, initial = {}) {
  const copy = { ...initial }
  if (selected.includes('basics')) {
    copy.category = source.category
    copy.location = [source.city, source.region, source.country].filter(Boolean).join(', ')
  }
  if (selected.includes('description')) copy.description = source.description
  if (selected.includes('pricing')) { copy.price = Number(source.price_per_night); copy.cleaningFee = Number(source.cleaning_fee) }
  if (selected.includes('amenities')) copy.amenities = source.amenities ?? []
  if (selected.includes('photos')) copy.image = source.cover_image_url
  if (selected.includes('address')) copy.address = source.address
  if (!copy.title) copy.title = `${source.title} (copie)`
  return copy
}
