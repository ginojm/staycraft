import { z } from 'zod'
import { pool } from './db.js'
import { calculatePricingQuote } from './pricing-engine.js'

const policySchema = z.object({
  scope: z.enum(['host', 'listing']),
  scopeId: z.string().uuid(),
  commissionModel: z.enum(['traveler_only', 'shared', 'host_only']),
  travelerRateBps: z.number().int().min(0).max(10000),
  hostRateBps: z.number().int().min(0).max(10000),
  travelerMinCents: z.number().int().min(0).nullable().optional(),
  travelerMaxCents: z.number().int().min(0).nullable().optional(),
  vatRateBps: z.number().int().min(0).max(10000).default(0),
  commissionBases: z.object({ lodging: z.boolean(), addons: z.boolean(), cleaning: z.boolean(), linen: z.boolean(), touristTax: z.literal(false), deposit: z.literal(false) }),
  validFrom: z.iso.date(),
  validTo: z.iso.date().nullable().optional(),
  enabled: z.boolean().default(true),
}).strict()

const taxRuleSchema = z.object({
  countryCode: z.string().length(2).default('FR'), region: z.string().trim().max(120).nullable().optional(),
  department: z.string().trim().max(120).nullable().optional(), commune: z.string().trim().max(120).nullable().optional(),
  codeInsee: z.string().trim().max(20).nullable().optional(), beneficiary: z.string().trim().min(1).max(120),
  accommodationCategory: z.string().trim().max(120).nullable().optional(), stars: z.number().int().min(0).max(5).nullable().optional(),
  unclassified: z.boolean().nullable().optional(), amountCentsPerPersonNight: z.number().int().min(0).nullable().optional(),
  percentBps: z.number().int().min(0).max(10000).nullable().optional(), capCentsPerPersonNight: z.number().int().min(0).nullable().optional(),
  validFrom: z.iso.date(), validTo: z.iso.date().nullable().optional(), sourceUrl: z.string().url().max(2048).nullable().optional(),
  status: z.enum(['draft', 'validated', 'retired']).default('draft'),
}).strict()

const simulationSchema = z.object({
  listingId: z.string().uuid(), checkIn: z.iso.date(), checkOut: z.iso.date(), guests: z.number().int().min(1).max(32),
  requestedAddons: z.array(z.object({ id: z.string().uuid(), quantity: z.number().int().min(1).max(12) })).max(25).default([]),
})

export function registerPricingAdminRoutes(app, auth, admin, route) {
  const serviceSchema = z.object({
    code: z.string().trim().min(1).max(50),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(5000).nullable().optional(),
    shortDescription: z.string().trim().max(240).nullable().optional(),
    longDescription: z.string().trim().max(5000).nullable().optional(),
    photoUrl: z.string().url().max(2048).nullable().optional(),
    category: z.enum(['arrival_departure', 'food', 'comfort', 'transport', 'experience', 'other']).default('other'),
    amountCents: z.number().int().min(0),
    billingUnit: z.enum(['stay', 'night', 'guest', 'guest_night', 'adult', 'child', 'unit', 'intervention', 'trip', 'hour']),
    minQuantity: z.number().int().min(1).default(1),
    maxQuantity: z.number().int().min(1).max(100).default(12),
    mandatory: z.boolean().default(false),
    commissionable: z.boolean().default(true),
    active: z.boolean().default(true),
    availabilityMode: z.enum(['always', 'scheduled', 'on_request']).default('always'),
    availableWeekdays: z.array(z.number().int().min(0).max(6)).max(7).default([0, 1, 2, 3, 4, 5, 6]),
    availableFrom: z.string().regex(/^\\d{2}:\\d{2}$/).nullable().optional(),
    availableTo: z.string().regex(/^\\d{2}:\\d{2}$/).nullable().optional(),
    minimumNoticeMinutes: z.number().int().min(0).max(525600).default(0),
    fulfillmentMode: z.enum(['auto', 'host_approval', 'on_request']).default('auto'),
    salesChannels: z.array(z.enum(['listing', 'booking', 'post_confirmation', 'pre_arrival', 'in_stay'])).min(1).default(['booking']),
  }).refine((value) => value.maxQuantity >= value.minQuantity, { message: 'La quantité maximale doit être supérieure ou égale à la quantité minimale.' })
  const ownedListing = async (req, res) => {
    const result = await pool.query(`SELECT l.id FROM listings l JOIN users u ON u.id=$2
      WHERE l.id=$1 AND l.status <> 'archived' AND (l.host_id=$2 OR u.role IN ('superhost','admin'))`, [req.params.listingId, req.userId])
    if (!result.rows[0]) { res.status(404).json({ error: 'Logement introuvable.' }); return false }
    return true
  }
  app.get('/api/listings/:listingId/pricing', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const [rules, services, taxProfile, catalog] = await Promise.all([
      pool.query('SELECT * FROM listing_pricing_rules WHERE listing_id=$1 ORDER BY priority DESC, starts_on NULLS LAST', [req.params.listingId]),
      pool.query('SELECT * FROM listing_services WHERE listing_id=$1 ORDER BY sort_order, name', [req.params.listingId]),
      pool.query('SELECT * FROM listing_tax_profiles WHERE listing_id=$1', [req.params.listingId]),
      pool.query(`SELECT ba.id, ba.code, ba.name, ba.description, ba.price, ba.category, ba.image_url AS "imageUrl", ba.price_unit AS "priceUnit", COALESCE(lba.enabled, true) AS selected
        FROM booking_addons ba LEFT JOIN listing_booking_addons lba ON lba.addon_id=ba.id AND lba.listing_id=$1
        WHERE ba.active=true ORDER BY ba.category_order, ba.sort_order, ba.name`, [req.params.listingId]),
    ])
    res.json({ rules: rules.rows, services: services.rows, taxProfile: taxProfile.rows[0] || null, catalog: catalog.rows })
  }))
  app.get('/api/listings/:listingId/pricing/taxes', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const listing = (await pool.query('SELECT city FROM listings WHERE id=$1', [req.params.listingId])).rows[0]
    const profile = (await pool.query('SELECT * FROM listing_tax_profiles WHERE listing_id=$1', [req.params.listingId])).rows[0] || null
    const rules = await pool.query('SELECT t.*, t.valid_from::text, t.valid_to::text FROM tourist_tax_rules t ORDER BY t.valid_from DESC')
    res.json({ profile, commune: listing.city, rules: rules.rows })
  }))
  app.patch('/api/listings/:listingId/pricing/taxes', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const data = z.object({ commune: z.string().trim().min(1).max(120), codeInsee: z.string().trim().max(20).default(''), classification: z.enum(['0','1','2','3','4','5','palace']), enabled: z.boolean() }).strict().parse(req.body)
    const result = await pool.query(`INSERT INTO listing_tax_profiles (listing_id,country_code,commune,code_insee,accommodation_category,stars,enabled,updated_by)
      VALUES ($1,'FR',$2,NULLIF($3,''),$4,$5,$6,$7) ON CONFLICT (listing_id) DO UPDATE SET country_code='FR',commune=EXCLUDED.commune,code_insee=EXCLUDED.code_insee,accommodation_category=EXCLUDED.accommodation_category,stars=EXCLUDED.stars,enabled=EXCLUDED.enabled,tax_rule_id=NULL,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`,
      [req.params.listingId, data.commune, data.codeInsee, data.classification === 'palace' ? 'palace' : 'meuble', data.classification === 'palace' ? null : Number(data.classification), data.enabled, req.userId])
    res.json({ profile: result.rows[0] })
  }))
  app.patch('/api/listings/:listingId/pricing/base', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const data = z.object({ price: z.number().positive().max(100000), cleaningFee: z.number().min(0).max(100000) }).strict().parse(req.body)
    const result = await pool.query(`UPDATE listings SET price_per_night=$2, cleaning_fee=$3, updated_at=now()
      WHERE id=$1 AND status <> 'archived' RETURNING id, price_per_night, cleaning_fee`, [req.params.listingId, data.price, data.cleaningFee])
    if (!result.rows[0]) return res.status(404).json({ error: 'Logement introuvable.' })
    res.json({ listing: result.rows[0] })
  }))
  app.post('/api/listings/:listingId/pricing/rules', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const schema = z.object({ ruleType: z.enum(['date', 'season', 'weekday', 'weekend', 'weekly_discount', 'monthly_discount', 'last_minute', 'early_bird']), startsOn: z.iso.date().nullable().optional(), endsOn: z.iso.date().nullable().optional(), dayOfWeek: z.number().int().min(0).max(6).nullable().optional(), amountCents: z.number().int().min(0).nullable().optional(), percentBps: z.number().int().min(-10000).max(10000).nullable().optional(), minimumNights: z.number().int().min(1).nullable().optional(), priority: z.number().int().min(-1000).max(1000).default(0), enabled: z.boolean().default(true) })
    const data = schema.parse(req.body)
    const result = await pool.query(`INSERT INTO listing_pricing_rules (listing_id,rule_type,starts_on,ends_on,day_of_week,amount_cents,percent_bps,minimum_nights,priority,enabled) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [req.params.listingId, data.ruleType, data.startsOn ?? null, data.endsOn ?? null, data.dayOfWeek ?? null, data.amountCents ?? null, data.percentBps ?? null, data.minimumNights ?? null, data.priority, data.enabled])
    res.status(201).json({ rule: result.rows[0] })
  }))
  app.patch('/api/listings/:listingId/pricing/rules/:ruleId', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const schema = z.object({ amountCents: z.number().int().min(0).nullable().optional(), percentBps: z.number().int().min(-10000).max(10000).nullable().optional(), enabled: z.boolean().optional() }).strict()
    const data = schema.parse(req.body)
    const updates = Object.entries({ amount_cents: data.amountCents, percent_bps: data.percentBps, enabled: data.enabled }).filter(([, value]) => value !== undefined)
    if (!updates.length) return res.status(400).json({ error: 'Aucune modification.' })
    const values = [req.params.ruleId, req.params.listingId]
    const clauses = updates.map(([column, value], index) => { values.push(value); return `${column}=$${index + 3}` })
    const result = await pool.query(`UPDATE listing_pricing_rules SET ${clauses.join(', ')}, updated_at=now() WHERE id=$1 AND listing_id=$2 RETURNING *`, values)
    if (!result.rows[0]) return res.status(404).json({ error: 'Règle tarifaire introuvable.' })
    res.json({ rule: result.rows[0] })
  }))
  app.post('/api/listings/:listingId/pricing/services', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const data = serviceSchema.parse(req.body)
    const result = await pool.query(`INSERT INTO listing_services (listing_id,code,name,description,short_description,long_description,photo_url,category,amount_cents,billing_unit,min_quantity,max_quantity,mandatory,commissionable,active,availability_mode,available_weekdays,available_from,available_to,minimum_notice_minutes,fulfillment_mode,sales_channels) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`, [req.params.listingId, data.code, data.name, data.description ?? null, data.shortDescription ?? null, data.longDescription ?? null, data.photoUrl ?? null, data.category, data.amountCents, data.billingUnit, data.minQuantity, data.maxQuantity, data.mandatory, data.commissionable, data.active, data.availabilityMode, data.availableWeekdays, data.availableFrom ?? null, data.availableTo ?? null, data.minimumNoticeMinutes, data.fulfillmentMode, data.salesChannels])
    res.status(201).json({ service: result.rows[0] })
  }))
  app.patch('/api/listings/:listingId/pricing/services/:serviceId', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const data = serviceSchema.partial().parse(req.body)
    const columns = { name: data.name, description: data.description, short_description: data.shortDescription, long_description: data.longDescription, photo_url: data.photoUrl, category: data.category, amount_cents: data.amountCents, billing_unit: data.billingUnit, min_quantity: data.minQuantity, max_quantity: data.maxQuantity, mandatory: data.mandatory, commissionable: data.commissionable, active: data.active, availability_mode: data.availabilityMode, available_weekdays: data.availableWeekdays, available_from: data.availableFrom, available_to: data.availableTo, minimum_notice_minutes: data.minimumNoticeMinutes, fulfillment_mode: data.fulfillmentMode, sales_channels: data.salesChannels }
    const updates = Object.entries(columns).filter(([, value]) => value !== undefined)
    if (!updates.length) return res.status(400).json({ error: 'Aucune modification.' })
    const values = [req.params.serviceId, req.params.listingId]
    const clauses = updates.map(([column, value], index) => { values.push(value); return `${column}=$${index + 3}` })
    const result = await pool.query(`UPDATE listing_services SET ${clauses.join(', ')}, updated_at=now() WHERE id=$1 AND listing_id=$2 RETURNING *`, values)
    if (!result.rows[0]) return res.status(404).json({ error: 'Prestation introuvable.' })
    res.json({ service: result.rows[0] })
  }))
  app.delete('/api/listings/:listingId/pricing/services/:serviceId', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const result = await pool.query('UPDATE listing_services SET active=false, updated_at=now() WHERE id=$1 AND listing_id=$2 RETURNING id', [req.params.serviceId, req.params.listingId])
    if (!result.rows[0]) return res.status(404).json({ error: 'Prestation introuvable.' })
    res.json({ archived: true })
  }))
  app.patch('/api/listings/:listingId/pricing/catalog/:addonId', auth, route(async (req, res) => {
    if (!await ownedListing(req, res)) return
    const data = z.object({ selected: z.boolean() }).strict().parse(req.body)
    const result = await pool.query(`INSERT INTO listing_booking_addons (listing_id, addon_id, enabled)
      SELECT $1, id, $3 FROM booking_addons WHERE id=$2 AND active=true
      ON CONFLICT (listing_id, addon_id) DO UPDATE SET enabled=EXCLUDED.enabled, updated_at=now()
      RETURNING listing_id, addon_id, enabled`, [req.params.listingId, req.params.addonId, data.selected])
    if (!result.rows[0]) return res.status(404).json({ error: 'Prestation du catalogue introuvable.' })
    res.json({ selection: result.rows[0] })
  }))
  app.patch('/api/admin/pricing/booking-addons/:addonId', auth, admin, route(async (req, res) => {
    const data = z.object({
      name: z.string().trim().min(1).max(120),
      description: z.string().trim().min(1).max(2000),
      price: z.number().positive().max(100000),
      category: z.string().trim().min(1).max(120),
      imageUrl: z.string().url().max(2048),
      priceUnit: z.enum(['fixed', 'hour']),
      active: z.boolean(),
    }).strict().parse(req.body)
    const result = await pool.query(`UPDATE booking_addons SET name=$2, description=$3, price=$4, category=$5, image_url=$6, price_unit=$7, active=$8, updated_at=now()
      WHERE id=$1 RETURNING id, code, name, description, price, category, image_url AS "imageUrl", price_unit AS "priceUnit", active`, [req.params.addonId, data.name, data.description, data.price, data.category, data.imageUrl, data.priceUnit, data.active])
    if (!result.rows[0]) return res.status(404).json({ error: 'Prestation du catalogue introuvable.' })
    res.json({ addon: result.rows[0] })
  }))
  app.get('/api/admin/pricing/overview', auth, admin, route(async (_req, res) => {
    const [settings, policies, taxRules, history, listings, hosts] = await Promise.all([
      pool.query('SELECT * FROM pricing_platform_settings WHERE id=true'),
      pool.query(`SELECT p.*, u.full_name AS host_name, l.title AS listing_title FROM pricing_commission_policies p LEFT JOIN users u ON u.id=p.scope_id AND p.scope='host' LEFT JOIN listings l ON l.id=p.scope_id AND p.scope='listing' ORDER BY p.enabled DESC, p.valid_from DESC`),
      pool.query('SELECT * FROM tourist_tax_rules ORDER BY valid_from DESC, created_at DESC'),
      pool.query('SELECT h.*, u.full_name AS administrator_name FROM pricing_configuration_history h LEFT JOIN users u ON u.id=h.changed_by ORDER BY h.changed_at DESC LIMIT 100'),
      pool.query("SELECT id, title, host_id, price_per_night, cleaning_fee, city, region, country, status FROM listings WHERE status <> 'archived' ORDER BY title"),
      pool.query("SELECT id, full_name, email FROM users WHERE role IN ('user','superhost','admin') AND is_active ORDER BY full_name"),
    ])
    res.json({ settings: settings.rows[0] || null, policies: policies.rows, taxRules: taxRules.rows, history: history.rows, listings: listings.rows, hosts: hosts.rows })
  }))

  app.post('/api/admin/pricing/policies', auth, admin, route(async (req, res) => {
    const data = policySchema.parse(req.body)
    const result = await pool.query(`INSERT INTO pricing_commission_policies
      (scope, scope_id, commission_model, traveler_rate_bps, host_rate_bps, traveler_min_cents, traveler_max_cents, vat_rate_bps, commission_bases, valid_from, valid_to, enabled, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13) RETURNING *`, [data.scope, data.scopeId, data.commissionModel, data.travelerRateBps, data.hostRateBps, data.travelerMinCents ?? null, data.travelerMaxCents ?? null, data.vatRateBps, JSON.stringify(data.commissionBases), data.validFrom, data.validTo ?? null, data.enabled, req.userId])
    await pool.query(`INSERT INTO pricing_configuration_history (entity_type, entity_id, changed_by, after_state) VALUES ('commission_policy',$1,$2,$3::jsonb)`, [result.rows[0].id, req.userId, JSON.stringify(result.rows[0])])
    res.status(201).json({ policy: result.rows[0] })
  }))

  app.patch('/api/admin/pricing/policies/:policyId', auth, admin, route(async (req, res) => {
    const data = policySchema.partial().parse(req.body)
    const columns = { commission_model: data.commissionModel, traveler_rate_bps: data.travelerRateBps, host_rate_bps: data.hostRateBps, traveler_min_cents: data.travelerMinCents, traveler_max_cents: data.travelerMaxCents, vat_rate_bps: data.vatRateBps, commission_bases: data.commissionBases, valid_from: data.validFrom, valid_to: data.validTo, enabled: data.enabled }
    const updates = Object.entries(columns).filter(([, value]) => value !== undefined)
    if (!updates.length) return res.status(400).json({ error: 'Aucune modification.' })
    const values = [req.params.policyId]
    const clauses = updates.map(([column, value], index) => { values.push(column === 'commission_bases' ? JSON.stringify(value) : value); return `${column}=$${index + 2}${column === 'commission_bases' ? '::jsonb' : ''}` })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const before = await client.query('SELECT row_to_json(p) AS state FROM pricing_commission_policies p WHERE id=$1 FOR UPDATE', [req.params.policyId])
      const result = await client.query(`UPDATE pricing_commission_policies SET ${clauses.join(', ')}, updated_at=now() WHERE id=$1 RETURNING *`, values)
      if (!result.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Politique introuvable.' }) }
      await client.query(`INSERT INTO pricing_configuration_history (entity_type, entity_id, changed_by, before_state, after_state) VALUES ('commission_policy',$1,$2,$3::jsonb,$4::jsonb)`, [req.params.policyId, req.userId, JSON.stringify(before.rows[0]?.state || null), JSON.stringify(result.rows[0])])
      await client.query('COMMIT')
      res.json({ policy: result.rows[0] })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.post('/api/admin/pricing/tax-rules', auth, admin, route(async (req, res) => {
    const data = taxRuleSchema.parse(req.body)
    if (data.amountCentsPerPersonNight == null && data.percentBps == null) return res.status(400).json({ error: 'Une taxe doit avoir un montant ou un pourcentage.' })
    if (!data.sourceUrl || !data.commune) return res.status(400).json({ error: 'Commune et source officielle obligatoires.' })
    if (data.unclassified && (data.percentBps < 100 || data.percentBps > 500 || data.capCentsPerPersonNight == null)) return res.status(400).json({ error: 'Pour un hébergement non classé, renseignez le taux officiel de 1 à 5 % et son plafond.' })
    const result = await pool.query(`INSERT INTO tourist_tax_rules
      (country_code, region, department, commune, code_insee, beneficiary, accommodation_category, stars, unclassified, amount_cents_per_person_night, percent_bps, cap_cents_per_person_night, valid_from, valid_to, source_url, status, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`, [data.countryCode, data.region ?? null, data.department ?? null, data.commune ?? null, data.codeInsee ?? null, data.beneficiary, data.accommodationCategory ?? null, data.stars ?? null, data.unclassified ?? null, data.amountCentsPerPersonNight ?? null, data.percentBps ?? null, data.capCentsPerPersonNight ?? null, data.validFrom, data.validTo ?? null, data.sourceUrl ?? null, data.status, req.userId])
    await pool.query(`INSERT INTO pricing_configuration_history (entity_type, entity_id, changed_by, after_state) VALUES ('tax_rule',$1,$2,$3::jsonb)`, [result.rows[0].id, req.userId, JSON.stringify(result.rows[0])])
    res.status(201).json({ taxRule: result.rows[0] })
  }))

  app.patch('/api/admin/pricing/tax-rules/:ruleId', auth, admin, route(async (req, res) => {
    const data = taxRuleSchema.partial().parse(req.body)
    const existing = (await pool.query('SELECT * FROM tourist_tax_rules WHERE id=$1', [req.params.ruleId])).rows[0]
    if (!existing) return res.status(404).json({ error: 'Règle fiscale introuvable.' })
    if (existing.status !== 'draft') return res.status(409).json({ error: 'Un tarif validé est conservé pour l’historique. Créez une nouvelle période.' })
    if (data.status === 'validated' && !(data.sourceUrl || existing.source_url)) return res.status(400).json({ error: 'Source officielle obligatoire avant validation.' })
    const columns = { country_code: data.countryCode, region: data.region, department: data.department, commune: data.commune, code_insee: data.codeInsee, beneficiary: data.beneficiary, accommodation_category: data.accommodationCategory, stars: data.stars, unclassified: data.unclassified, amount_cents_per_person_night: data.amountCentsPerPersonNight, percent_bps: data.percentBps, cap_cents_per_person_night: data.capCentsPerPersonNight, valid_from: data.validFrom, valid_to: data.validTo, source_url: data.sourceUrl, status: data.status }
    const updates = Object.entries(columns).filter(([, value]) => value !== undefined)
    if (!updates.length) return res.status(400).json({ error: 'Aucune modification.' })
    const values = [req.params.ruleId]
    const clauses = updates.map(([column, value], index) => { values.push(value); return `${column}=$${index + 2}` })
    const result = await pool.query(`UPDATE tourist_tax_rules SET ${clauses.join(', ')} WHERE id=$1 AND status='draft' RETURNING *`, values)
    if (!result.rows[0]) return res.status(404).json({ error: 'Règle fiscale introuvable.' })
    await pool.query(`INSERT INTO pricing_configuration_history (entity_type, entity_id, changed_by, after_state) VALUES ('tax_rule',$1,$2,$3::jsonb)`, [req.params.ruleId, req.userId, JSON.stringify(result.rows[0])])
    res.json({ taxRule: result.rows[0] })
  }))

  app.post('/api/admin/pricing/simulate', auth, admin, route(async (req, res) => {
    const data = simulationSchema.parse(req.body)
    res.json(await calculatePricingQuote(pool, data))
  }))
}
