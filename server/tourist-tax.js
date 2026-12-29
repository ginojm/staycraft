import { findCommune, geographyError } from './tax-geography.js'

export function taxRuleMatchesProfile(rule, profile) {
  const reference = findCommune(rule.commune)
  if (reference && rule.code_insee && rule.code_insee !== reference.code) return false
  const normalize = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()
  const locationMatches = profile.code_insee && rule.code_insee
    ? profile.code_insee === rule.code_insee
    : normalize(rule.commune) !== '' && normalize(rule.commune) === normalize(profile.commune)
  const palace = profile.accommodation_category === 'palace'
  return rule.country_code === profile.country_code && locationMatches &&
    (palace ? rule.accommodation_category === 'palace' : rule.accommodation_category !== 'palace' &&
      (rule.accommodation_category == null || rule.accommodation_category === profile.accommodation_category) &&
      (Number(profile.stars) === 0 ? rule.unclassified === true : rule.unclassified !== true && Number(rule.stars) === Number(profile.stars)))
}

export function selectTouristTaxRule(rules, profile, date) {
  date = fiscalDate(date)
  const official = findCommune(profile.commune)
  if (official && profile.code_insee && geographyError(profile)) throw configurationError(geographyError(profile))
  const valid = rules.filter((rule) => rule.status === 'validated' && taxRuleMatchesProfile(rule, profile) &&
    fiscalDate(rule.valid_from) <= date && (!rule.valid_to || fiscalDate(rule.valid_to) >= date))
    .sort((a, b) => fiscalDate(b.valid_from).localeCompare(fiscalDate(a.valid_from)))
  if (!valid.length) throw Object.assign(new Error('Taxe de séjour : aucun tarif validé pour cette commune, ce classement et ces dates.'), { code: 'TOURIST_TAX_CONFIGURATION', statusCode: 422 })
  if (valid.length > 1) throw configurationError('plusieurs tarifs concurrents pour cette commune et ce classement.')
  return valid[0]
}
const configurationError = (message) => Object.assign(new Error(`Taxe de séjour : ${message}`), { code: 'TOURIST_TAX_CONFIGURATION', statusCode: 422 })

// DATE is not an instant. SQL callers use to_char; this adapter handles pg's
// default DATE parser (local midnight) for legacy callers, without a UTC shift.
export function fiscalDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw configurationError('date fiscale invalide.')
    return `${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,'0')}-${String(value.getDate()).padStart(2,'0')}`
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw configurationError('date civile attendue au format AAAA-MM-JJ.')
  const parsed = new Date(`${value}T12:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0,10) !== value) throw configurationError('date civile invalide.')
  return value
}
export const fiscalDateColumns = (alias = '') => {
  const prefix = alias ? `${alias}.` : ''
  return `to_char(${prefix}valid_from, 'YYYY-MM-DD') AS valid_from, to_char(${prefix}valid_to, 'YYYY-MM-DD') AS valid_to`
}

export function fiscalCoverage(rules, profile, start, end) {
  const matching = rules.filter((rule) => rule.status === 'validated' && taxRuleMatchesProfile(rule, profile))
  // Split at civil boundaries: no daily iteration required even for many years.
  const next = (date) => new Date(Date.parse(`${date}T12:00:00Z`)+86400000).toISOString().slice(0,10)
  const boundaries = new Set([start,next(end)])
  for (const rule of matching) {
    const from = fiscalDate(rule.valid_from), to = rule.valid_to ? fiscalDate(rule.valid_to) : null
    if (from > start && from <= end) boundaries.add(from)
    if (to && to >= start && to < end) boundaries.add(next(to))
  }
  const dates = [...boundaries].sort(); const gaps = [], conflicts = []
  for (let i=0;i<dates.length-1;i++) {
    const from=dates[i], until=new Date(Date.parse(`${dates[i+1]}T12:00:00Z`)-86400000).toISOString().slice(0,10)
    const active=matching.filter((rule)=>fiscalDate(rule.valid_from)<=from&&(!rule.valid_to||fiscalDate(rule.valid_to)>=from))
    if (!active.length) gaps.push({ from, until })
    if (active.length>1) conflicts.push({ from, until, ruleIds:active.map((rule)=>rule.id) })
  }
  return { gaps, conflicts }
}
