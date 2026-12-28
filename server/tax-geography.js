import catalog from './data/communes-martinique.json' with { type: 'json' }

export const normalizeCommune = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/œ/g, 'oe').trim().toLowerCase()
export const communes = catalog.communes.map((row) => ({ name: row.nom, code: row.code, department: row.codeDepartement, region: row.codeRegion, country: 'FR', postalCodes: row.codesPostaux }))
export function findCommune(name) { return communes.find((row) => normalizeCommune(row.name) === normalizeCommune(name)) }
export function geographyError(profile) {
  const found = findCommune(profile.commune)
  if (!found) return 'Commune absente du référentiel officiel chargé ; configuration à vérifier.'
  if (profile.country_code !== found.country || profile.code_insee !== found.code) return 'Code INSEE ou pays incohérent avec la commune officielle.'
  if (profile.department && ![found.department, 'Martinique'].includes(profile.department)) return 'Département incohérent avec la commune officielle.'
  return null
}
export function resolveTaxGeography(data) {
  const found = findCommune(data.commune)
  if (!found) throw Object.assign(new Error('Sélectionnez une commune du référentiel officiel.'), { statusCode: 400 })
  if (data.codeInsee && data.codeInsee !== found.code) throw Object.assign(new Error('Le code INSEE ne correspond pas à la commune sélectionnée (ce n’est pas le code postal).'), { statusCode: 400 })
  if (data.countryCode && data.countryCode !== found.country) throw Object.assign(new Error('Pays incohérent avec la commune.'), { statusCode: 400 })
  if (data.department && ![found.department, 'Martinique'].includes(data.department)) throw Object.assign(new Error('Département incohérent avec la commune.'), { statusCode: 400 })
  return { ...data, commune: found.name, codeInsee: found.code, countryCode: found.country, department: found.department, region: found.region }
}
