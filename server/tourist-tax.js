export function taxRuleMatchesProfile(rule, profile) {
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
  const valid = rules.filter((rule) => rule.status === 'validated' && taxRuleMatchesProfile(rule, profile) &&
    String(rule.valid_from).slice(0, 10) <= date && (!rule.valid_to || String(rule.valid_to).slice(0, 10) >= date))
    .sort((a, b) => String(b.valid_from).localeCompare(String(a.valid_from)))
  if (!valid.length) throw Object.assign(new Error('Taxe de séjour : aucun tarif validé pour cette commune, ce classement et ces dates.'), { code: 'TOURIST_TAX_CONFIGURATION', statusCode: 422 })
  if (valid.length > 1 && String(valid[0].valid_from) === String(valid[1].valid_from)) throw Object.assign(new Error('Taxe de séjour : plusieurs tarifs concurrents pour cette commune et ce classement.'), { code: 'TOURIST_TAX_CONFIGURATION', statusCode: 422 })
  return valid[0]
}
