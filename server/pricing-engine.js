import { selectTouristTaxRule, fiscalDateColumns } from './tourist-tax.js'
import { attachFinancialContext } from './financial-allocation.js'
const DAY_MS = 86_400_000

export const DEFAULT_COMMISSION_BASES = Object.freeze({
  lodging: true,
  addons: true,
  cleaning: false,
  linen: false,
  touristTax: false,
  deposit: false,
})

export function eurosToCents(value) {
  const text = String(value ?? '0').trim()
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error(`Invalid monetary amount: ${value}`)
  const [whole, fraction = ''] = text.split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
}

export function centsToEuros(cents) {
  if (!Number.isInteger(cents)) throw new Error('Monetary values must be integer cents')
  return (cents / 100).toFixed(2)
}

export function countNights(checkIn, checkOut) {
  const start = Date.parse(`${checkIn}T00:00:00Z`)
  const end = Date.parse(`${checkOut}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Invalid booking dates')
  return Math.round((end - start) / DAY_MS)
}

function datesBetween(checkIn, nights) {
  const start = Date.parse(`${checkIn}T00:00:00Z`)
  return Array.from({ length: nights }, (_, index) => new Date(start + index * DAY_MS).toISOString().slice(0, 10))
}

function clamp(value, min, max) {
  if (min !== null && min !== undefined) value = Math.max(value, Number(min))
  if (max !== null && max !== undefined) value = Math.min(value, Number(max))
  return value
}

function bpsAmount(baseCents, rateBps) {
  return Math.round((baseCents * Number(rateBps)) / 10_000)
}

function ruleApplies(rule, date, nights) {
  if (!rule.enabled) return false
  if (rule.starts_on && date < String(rule.starts_on).slice(0, 10)) return false
  if (rule.ends_on && date > String(rule.ends_on).slice(0, 10)) return false
  if (rule.minimum_nights && nights < Number(rule.minimum_nights)) return false
  if (rule.day_of_week !== null && rule.day_of_week !== undefined) {
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay()
    if (weekday !== Number(rule.day_of_week)) return false
  }
  return true
}

export function selectNightlyRate(baseCents, rules, date, nights) {
  const applicable = rules
    .filter((rule) => ['date', 'season', 'weekday', 'weekend'].includes(rule.rule_type) && ruleApplies(rule, date, nights))
    .sort((a, b) => Number(b.priority) - Number(a.priority) || String(b.rule_type).localeCompare(String(a.rule_type)))
  const rule = applicable[0]
  if (!rule) return { cents: baseCents, ruleId: null }
  if (rule.amount_cents !== null && rule.amount_cents !== undefined) return { cents: Number(rule.amount_cents), ruleId: rule.id }
  return { cents: Math.max(0, baseCents + bpsAmount(baseCents, rule.percent_bps)), ruleId: rule.id }
}

function applyDiscount(total, rules, nights) {
  const candidates = rules
    .filter((rule) => rule.enabled && ['weekly_discount', 'monthly_discount'].includes(rule.rule_type))
    .filter((rule) => (rule.rule_type === 'monthly_discount' ? nights >= 30 : nights >= 7))
    .filter((rule) => rule.minimum_nights === null || rule.minimum_nights === undefined || nights >= Number(rule.minimum_nights))
    .sort((a, b) => Number(b.priority) - Number(a.priority))
  const rule = candidates[0]
  if (!rule || rule.percent_bps === null || rule.percent_bps === undefined) return { amount: 0, ruleId: null }
  const amount = Math.max(0, bpsAmount(total, Math.abs(Number(rule.percent_bps))))
  return { amount, ruleId: rule.id }
}

function getCommission(policy, platformSettings) {
  if (policy) return { ...policy, commission_bases: { ...DEFAULT_COMMISSION_BASES, ...(policy.commission_bases || {}) } }
  const settings = platformSettings || {}
  return {
    enabled: Boolean(settings.enabled),
    commission_model: settings.commission_model || 'traveler_only',
    traveler_rate_bps: Number(settings.traveler_rate_bps || 0),
    host_rate_bps: Number(settings.host_rate_bps || 0),
    traveler_min_cents: settings.traveler_min_cents,
    traveler_max_cents: settings.traveler_max_cents,
    vat_rate_bps: Number(settings.vat_rate_bps || 0),
    commission_bases: { ...DEFAULT_COMMISSION_BASES, ...(settings.commission_bases || {}) },
    legacy_service_fee_bps: Number(settings.legacy_service_fee_bps ?? 1200),
  }
}

export function calculateQuote({ listing, rules = [], addons = [], services = [], commissionPolicy, platformSettings, taxRule, taxRules, taxProfile, billingVatRateBps = 0, checkIn, checkOut, guests, taxableGuests = guests, requestedAddons = [] }) {
  const nights = countNights(checkIn, checkOut)
  if (!Number.isInteger(guests) || guests < 1) throw new Error('Invalid guest count')
  if (!Number.isInteger(taxableGuests) || taxableGuests < 0 || taxableGuests > guests) throw Object.assign(new Error('Nombre de voyageurs assujettis invalide.'), { statusCode: 400 })
  const dates = datesBetween(checkIn, nights)
  const baseCents = eurosToCents(listing.price_per_night)
  const nightlyBreakdown = dates.map((date) => {
    const selected = selectNightlyRate(baseCents, rules, date, nights)
    return { date, cents: selected.cents, ruleId: selected.ruleId }
  })
  const grossLodgingCents = nightlyBreakdown.reduce((sum, night) => sum + night.cents, 0)
  const discount = applyDiscount(grossLodgingCents, rules, nights)
  const lodgingNetCents = grossLodgingCents - discount.amount

  const available = new Map([...addons, ...services].map((item) => [String(item.id), item]))
  const mandatoryRequests = services.filter((item) => item.mandatory).map((item) => ({ id: item.id, quantity: 1 }))
  const selected = [...mandatoryRequests, ...requestedAddons].map((requested) => {
    const item = available.get(String(requested.id))
    if (!item || (item.active === false)) throw new Error('Selected service is not available')
    const quantity = Number(requested.quantity || 1)
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 12) throw new Error('Invalid service quantity')
    if (item.price_unit === 'fixed' && quantity !== 1) throw new Error('A fixed service quantity must be one')
    const unitCents = item.amount_cents !== undefined ? Number(item.amount_cents) : eurosToCents(item.price)
    const multiplier = item.price_unit === 'per_night' || item.billing_unit === 'night' ? nights : item.price_unit === 'per_guest' || item.billing_unit === 'guest' ? guests : item.billing_unit === 'guest_night' ? guests * nights : 1
    return { id: item.id, code: item.code, name: item.name, quantity, unitCents, lineTotalCents: unitCents * quantity * multiplier, priceUnit: item.price_unit || item.billing_unit || 'fixed', commissionable: item.commissionable !== false }
  })
  const addonsCents = selected.reduce((sum, item) => sum + item.lineTotalCents, 0)
  const cleaningCents = eurosToCents(listing.cleaning_fee || '0')
  const linenCents = 0
  const commission = getCommission(commissionPolicy, platformSettings)
  const commissionBaseCents = (commission.commission_bases.lodging ? lodgingNetCents : 0) + (commission.commission_bases.addons ? selected.filter((item) => item.commissionable).reduce((sum, item) => sum + item.lineTotalCents, 0) : 0) + (commission.commission_bases.cleaning ? cleaningCents : 0) + (commission.commission_bases.linen ? linenCents : 0)
  const newPolicyActive = Boolean(commission.enabled)
  const travelerRate = newPolicyActive ? (commission.commission_model === 'host_only' ? 0 : Number(commission.traveler_rate_bps)) : Number(commission.legacy_service_fee_bps)
  const hostRate = newPolicyActive && commission.commission_model !== 'traveler_only' ? Number(commission.host_rate_bps) : 0
  const travelerCommissionBeforeBounds = bpsAmount(commissionBaseCents, travelerRate)
  const travelerCommissionCents = clamp(travelerCommissionBeforeBounds, commission.traveler_min_cents, commission.traveler_max_cents)
  const hostCommissionCents = bpsAmount(commissionBaseCents, hostRate)
  const travelerCommissionVatCents = bpsAmount(travelerCommissionCents, commission.vat_rate_bps)

  let touristTaxCents = 0
  let taxRuleId = null
  const taxBreakdown = []
  if (taxProfile?.enabled) {
    if (!taxRule && !taxRules) throw new Error('Tourist tax configuration is missing a validated rule')
    for (const night of nightlyBreakdown) {
      const rule = taxRules ? selectTouristTaxRule(taxRules, taxProfile, night.date) : taxRule
      taxRuleId ??= rule.id
      const netNightCents = grossLodgingCents ? Math.round(night.cents * lodgingNetCents / grossLodgingCents) : 0
      const perPersonNight = rule.amount_cents_per_person_night != null
        ? Number(rule.amount_cents_per_person_night)
        : Math.round(netNightCents * Number(rule.percent_bps) / (guests * 10000))
      const capped = rule.cap_cents_per_person_night != null ? Math.min(perPersonNight, Number(rule.cap_cents_per_person_night)) : perPersonNight
      touristTaxCents += capped * taxableGuests
      taxBreakdown.push({ date: night.date, ruleId: rule.id, perPersonNightCents: capped, taxableGuests, totalCents: capped * taxableGuests, sourceUrl: rule.source_url || null })
    }
  }
  const serviceFeeCents = travelerCommissionCents + travelerCommissionVatCents
  const vatCents = bpsAmount(lodgingNetCents, billingVatRateBps) + bpsAmount(addonsCents + cleaningCents + linenCents + serviceFeeCents, billingVatRateBps)
  const travelerTotalCents = lodgingNetCents + addonsCents + cleaningCents + linenCents + serviceFeeCents + touristTaxCents + vatCents
  const hostNetCents = Math.max(0, lodgingNetCents + addonsCents + cleaningCents + linenCents - hostCommissionCents)
  return {
    currency: 'EUR',
    input: { listingId: listing.id, checkIn, checkOut, guests, taxableGuests, requestedAddons, taxBreakdown, billingVat: { rateBps: billingVatRateBps, amountCents: vatCents, addedToTotal: true } },
    nights,
    nightlyBreakdown,
    addons: selected,
    totals: { grossLodgingCents, discountsCents: discount.amount, lodgingNetCents, addonsCents, cleaningCents, linenCents, serviceFeeCents, vatCents, touristTaxCents, travelerTotalCents, hostCommissionCents, hostNetCents },
    commission: { model: newPolicyActive ? commission.commission_model : 'legacy_traveler_only', baseCents: commissionBaseCents, travelerRateBps: travelerRate, hostRateBps: hostRate, travelerCommissionCents, travelerCommissionVatCents, hostCommissionCents },
    tax: { ruleId: taxRuleId, amountCents: touristTaxCents, configured: Boolean(taxProfile?.enabled) },
    taxRuleId,
  }
}

export async function calculatePricingQuote(client, input) {
  const listingResult = await client.query(`SELECT id, host_id, price_per_night, cleaning_fee, category, city, region, country, max_guests FROM listings WHERE id = $1 AND status = 'published'`, [input.listingId])
  const listing = listingResult.rows[0]
  if (!listing) throw Object.assign(new Error('Ce logement n’est plus disponible.'), { statusCode: 404 })
  if (input.guests > Number(listing.max_guests)) throw Object.assign(new Error(`Ce logement accepte au maximum ${listing.max_guests} voyageurs.`), { statusCode: 400 })
  // A pg Client can execute only one query at a time. Keep these reads sequential,
  // especially when the caller is inside the booking transaction.
  const rules = await client.query('SELECT * FROM listing_pricing_rules WHERE listing_id = $1 AND enabled = true ORDER BY priority DESC', [input.listingId])
  const addons = await client.query(`SELECT ba.id, ba.code, ba.name, ba.price, ba.price_unit, ba.active
    FROM booking_addons ba LEFT JOIN listing_booking_addons lba ON lba.addon_id=ba.id AND lba.listing_id=$2
    WHERE ba.id = ANY($1::uuid[]) AND ba.active = true AND COALESCE(lba.enabled, true)`, [input.requestedAddons.map((item) => item.id), input.listingId])
  const services = await client.query('SELECT id, code, name, amount_cents, billing_unit, active, commissionable FROM listing_services WHERE listing_id = $1 AND active = true', [input.listingId])
  const platform = await client.query('SELECT * FROM pricing_platform_settings WHERE id = true')
  const policy = await client.query(`SELECT * FROM pricing_commission_policies WHERE enabled = true AND ((scope = 'listing' AND scope_id = $1) OR (scope = 'host' AND scope_id = $2) OR (scope = 'platform' AND scope_id IS NULL)) AND valid_from <= $3::date AND (valid_to IS NULL OR valid_to >= $3::date) ORDER BY CASE scope WHEN 'listing' THEN 1 WHEN 'host' THEN 2 ELSE 3 END, valid_from DESC LIMIT 1`, [input.listingId, listing.host_id, input.checkIn])
  const taxProfileResult = await client.query('SELECT * FROM listing_tax_profiles WHERE listing_id = $1', [input.listingId])
  const taxProfile = taxProfileResult.rows[0]
  let taxRule = null
  let taxRules
  if (taxProfile?.enabled) {
    const result = await client.query(`SELECT t.*, ${fiscalDateColumns('t')} FROM tourist_tax_rules t WHERE t.status = 'validated' AND t.country_code = $1 AND t.valid_from < $3::date AND (t.valid_to IS NULL OR t.valid_to >= $2::date) AND ($4::uuid IS NULL OR t.id=$4::uuid)`, [taxProfile.country_code, input.checkIn, input.checkOut, taxProfile.tax_rule_id || null])
    taxRules = result.rows
  }
  const availableIds = new Set([...addons.rows, ...services.rows].map((row) => String(row.id)))
  if (input.requestedAddons.some((item) => !availableIds.has(String(item.id)))) throw Object.assign(new Error('Une option sélectionnée n’est plus disponible.'), { statusCode: 400 })
  const entity = (await client.query('SELECT vat_regime, vat_default_rate_bps FROM billing_legal_entity_versions WHERE valid_from <= CURRENT_DATE AND (valid_to IS NULL OR valid_to >= CURRENT_DATE) ORDER BY valid_from DESC, version_no DESC LIMIT 1')).rows[0]
  const billingVatRateBps = entity?.vat_regime === 'normal' ? Number(entity.vat_default_rate_bps) : 0
  return attachFinancialContext(client,calculateQuote({ listing, rules: rules.rows, addons: addons.rows, services: services.rows, commissionPolicy: policy.rows[0], platformSettings: platform.rows[0], taxRule, taxRules, taxProfile, ...input, billingVatRateBps }),listing)
}

export async function persistPricingSnapshot(client, reservationId, quote) {
  const totals = quote.totals
  const inserted=await client.query(`INSERT INTO reservation_pricing_snapshots
    (reservation_id, currency, input, nightly_breakdown, gross_lodging_cents, discounts_cents, addons_cents, cleaning_cents, linen_cents, service_fee_cents, tourist_tax_cents, host_commission_cents, traveler_total_cents, host_net_cents, tax_rule_id)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    ON CONFLICT (reservation_id) DO NOTHING RETURNING reservation_id`, [reservationId, quote.currency, JSON.stringify(quote.input), JSON.stringify(quote.nightlyBreakdown), totals.grossLodgingCents, totals.discountsCents, totals.addonsCents, totals.cleaningCents, totals.linenCents, totals.serviceFeeCents, totals.touristTaxCents, totals.hostCommissionCents, totals.travelerTotalCents, totals.hostNetCents, quote.taxRuleId])
  if(inserted.rowCount&&quote.input?.financialAllocation){const a=quote.input.financialAllocation;await client.query('INSERT INTO reservation_financial_allocations(reservation_id,owner_id,contract_version_id,snapshot) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[reservationId,a.ownerId,a.contractVersionId,a])}
}

export async function recordPricingTransactions(client, reservationId, quote, providerPaymentId = null) {
  const totals = quote.totals
  const rows = [
    ['traveler_charge', totals.travelerTotalCents, `pricing:${reservationId}:traveler_charge`, { providerPaymentId }],
    ['traveler_commission', totals.serviceFeeCents, `pricing:${reservationId}:traveler_commission`, {}],
    ['host_commission', -totals.hostCommissionCents, `pricing:${reservationId}:host_commission`, {}],
    ['tourist_tax', totals.touristTaxCents, `pricing:${reservationId}:tourist_tax`, {}],
  ]
  for (const [kind, amountCents, idempotencyKey, metadata] of rows) {
    await client.query(`INSERT INTO financial_transactions (reservation_id, kind, amount_cents, status, idempotency_key, metadata) VALUES ($1,$2,$3,'posted',$4,$5::jsonb) ON CONFLICT (idempotency_key) DO NOTHING`, [reservationId, kind, amountCents, idempotencyKey, JSON.stringify(metadata)])
  }
}
