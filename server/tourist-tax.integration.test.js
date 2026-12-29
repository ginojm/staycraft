import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import jwt from 'jsonwebtoken'

test('tax profiles are owner-isolated and validated commune/classification defaults enter the booking quote', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const database = `staycraft_tax_${randomUUID().replaceAll('-', '')}`
  let pool, api, stop
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${database}`
    const env = { ...process.env, DATABASE_URL: url.href, DOTENV_CONFIG_PATH: '__no_local_env__', APP_ENV: 'staging', STRIPE_MODE: 'disabled', ENABLE_STRIPE_PAYMENTS: 'false', ENABLE_PAYOUTS: 'false', ENABLE_SCHEDULED_MESSAGES: 'false', ENABLE_CALENDAR_SYNC: 'false', NODE_ENV: 'test', STAYCRAFT_TEST_NO_LISTEN: '1', JWT_SECRET: 'tax_integration_isolated_secret_placeholder_1234567890' }
    const migration = spawnSync(process.execPath, ['server/migrate.js'], { env, encoding: 'utf8' })
    assert.equal(migration.status, 0, migration.stderr || migration.stdout)
    Object.assign(process.env, env)
    const application = await import('./index.js')
    pool = (await import('./db.js')).pool; stop = application.stopBackgroundTasksForTests
    api = application.app.listen(0)
    const owner = randomUUID(), stranger = randomUUID(), superhost = randomUUID(), listing = randomUUID()
    for (const [id, role] of [[owner, 'user'], [stranger, 'user'], [superhost, 'superhost']]) await pool.query('INSERT INTO users (id,full_name,email,role,email_verified_at) VALUES ($1,$2,$3,$4,now())', [id, 'Tax Test', `${id}@example.test`, role])
    await pool.query(`INSERT INTO listings (id,host_id,title,description,city,region,country,category,price_per_night,cover_image_url,status,cleaning_fee) VALUES ($1,$2,'Tax test','Isolated tax listing','Fort-de-France','Martinique','France','Villa',100,'https://example.test/tax.jpg','published',60)`, [listing, owner])
    const request = (path, user, method = 'GET', body) => fetch(`http://127.0.0.1:${api.address().port}/api${path}`, { method, headers: { authorization: `Bearer ${jwt.sign({}, env.JWT_SECRET, { subject: user, issuer: 'foyaltoloman-api' })}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const profile = { commune: 'Fort-de-France', codeInsee: '', classification: '3', enabled: true }
    assert.equal((await request(`/listings/${listing}/pricing/taxes`, stranger, 'PATCH', profile)).status, 404)
    assert.equal((await request(`/listings/${listing}/pricing/taxes`, owner, 'PATCH', profile)).status, 200)
    const quoteInput = { listingId: listing, checkIn: '2030-01-10', checkOut: '2030-01-14', guests: 2, taxableGuests: 2 }
    assert.equal((await request('/pricing/quote', owner, 'POST', quoteInput)).status, 422)
    const rule = { countryCode: 'FR', commune: 'Fort-de-France', beneficiary: 'Test only', accommodationCategory: 'meuble', stars: 3, unclassified: false, amountCentsPerPersonNight: 200, validFrom: '2030-01-01', validTo: '2030-12-31', sourceUrl: 'https://example.test/isolated-test-only', status: 'draft' }
    assert.equal((await request('/admin/pricing/tax-rules', owner, 'POST', rule)).status, 403)
    const created = await request('/admin/pricing/tax-rules', superhost, 'POST', rule)
    assert.equal(created.status, 201)
    const { taxRule } = await created.json()
    assert.equal((await request(`/admin/pricing/tax-rules/${taxRule.id}`, superhost, 'PATCH', { status: 'validated' })).status, 200)
    assert.equal((await request(`/admin/pricing/tax-rules/${taxRule.id}`, superhost, 'PATCH', { amountCentsPerPersonNight: 999 })).status, 409)
    const response = await request('/pricing/quote', owner, 'POST', quoteInput)
    assert.equal(response.status, 200)
    const quote = await response.json()
    assert.equal(quote.totals.travelerTotalCents, 52400)
    assert.equal(quote.input.taxBreakdown.length, 4)
    const exempt = await (await request('/pricing/quote', owner, 'POST', { ...quoteInput, taxableGuests: 1 })).json()
    assert.equal(exempt.totals.touristTaxCents, 800)
    const persisted = await (await request(`/listings/${listing}/pricing/taxes`, owner)).json()
    assert.equal(persisted.profile.stars, 3)
    assert.equal(persisted.profile.commune, 'Fort-de-France')
    assert.equal(persisted.profile.code_insee, '97209')
    const wrongGeo = await request(`/listings/${listing}/pricing/taxes`, owner, 'PATCH', { ...profile, codeInsee: '97200' })
    assert.equal(wrongGeo.status, 400)
    // Future year: no automatic extension of the current rule.
    assert.equal((await request('/pricing/quote', stranger, 'POST', { ...quoteInput, checkIn:'2031-01-01',checkOut:'2031-01-02' })).status,422)
    const following = await request('/admin/pricing/tax-rules', superhost, 'POST', { ...rule,validFrom:'2031-01-01',validTo:'2031-12-31',amountCentsPerPersonNight:300,status:'validated' })
    assert.equal(following.status,201)
    const yearBoundary = await request('/pricing/quote', stranger, 'POST', {...quoteInput,checkIn:'2030-12-31',checkOut:'2031-01-02'})
    assert.equal(yearBoundary.status,200)
    assert.equal((await yearBoundary.json()).totals.touristTaxCents,1000)
    const conflict = await request('/admin/pricing/tax-rules', superhost, 'POST', {...rule,validFrom:'2030-06-01',status:'validated'})
    assert.equal(conflict.status,409)
    const single = await request('/admin/pricing/tax-rules', superhost, 'POST', {...rule,validFrom:'2032-01-01',validTo:'2032-01-01',status:'validated'})
    assert.equal(single.status,201)
    assert.equal((await single.json()).warnings.length,1)
    assert.equal((await request('/pricing/quote',stranger,'POST',{...quoteInput,checkIn:'2032-01-01',checkOut:'2032-01-02'})).status,200)
    assert.equal((await request('/pricing/quote',stranger,'POST',{...quoteInput,checkIn:'2032-01-01',checkOut:'2032-01-03'})).status,422)
    assert.equal((await request('/admin/pricing/tax-rules',superhost,'POST',{...rule,validFrom:'2033-01-01',validTo:null,status:'validated'})).status,400)
    const open = await request('/admin/pricing/tax-rules',superhost,'POST',{...rule,validFrom:'2033-01-01',validTo:null,openEndedReason:'TEST ONLY - fictional open-ended source',status:'validated'})
    assert.equal(open.status,201)
    assert.equal((await request('/pricing/quote',stranger,'POST',{...quoteInput,checkIn:'2035-01-01',checkOut:'2035-01-02'})).status,200)
    // Explicitly pinned rules must not bypass the validity of later nights.
    await pool.query('UPDATE listing_tax_profiles SET tax_rule_id=$1 WHERE listing_id=$2',[taxRule.id,listing])
    assert.equal((await request('/pricing/quote',stranger,'POST',{...quoteInput,checkIn:'2030-12-31',checkOut:'2031-01-02'})).status,422)
    await pool.query('UPDATE listing_tax_profiles SET tax_rule_id=NULL WHERE listing_id=$1',[listing])
    // The correction procedure repairs a proven postal-code error, not another
    // valid INSEE code. It leaves all regulatory periods unchanged.
    const periods=(await pool.query('SELECT id,valid_from::text,valid_to::text FROM tourist_tax_rules ORDER BY id')).rows
    await pool.query("UPDATE listing_tax_profiles SET code_insee='97200' WHERE listing_id=$1",[listing])
    assert.equal((await request('/pricing/quote',stranger,'POST',quoteInput)).status,422)
    const repair=await readFile(new URL('./migrations/044_tax_geography_correction.sql',import.meta.url),'utf8')
    await pool.query(repair)
    assert.equal((await pool.query('SELECT code_insee FROM listing_tax_profiles WHERE listing_id=$1',[listing])).rows[0].code_insee,'97209')
    assert.deepEqual((await pool.query('SELECT id,valid_from::text,valid_to::text FROM tourist_tax_rules ORDER BY id')).rows,periods)
    await pool.query("UPDATE listing_tax_profiles SET code_insee='97213' WHERE listing_id=$1",[listing])
    await pool.query(repair)
    assert.equal((await pool.query('SELECT code_insee FROM listing_tax_profiles WHERE listing_id=$1',[listing])).rows[0].code_insee,'97213')
    await pool.query("UPDATE listing_tax_profiles SET code_insee='97234' WHERE listing_id=$1",[listing])
    await pool.query(repair)
    assert.equal((await pool.query('SELECT code_insee FROM listing_tax_profiles WHERE listing_id=$1',[listing])).rows[0].code_insee,'97234')
    await request(`/listings/${listing}/pricing/taxes`,owner,'PATCH',profile)
    const control=await request('/admin/pricing/tax-control?year=2032',superhost)
    assert.equal(control.status,200)
    const report=(await control.json()).listings.find((item)=>item.id===listing)
    assert.ok(report.anomalies.includes('Périodes sans tarif validé.'))
    assert.deepEqual(report.gaps,[{from:'2032-01-02',until:'2032-12-31'}])
    assert.ok(report.rules.every(item=>item.valid_from<='2032-12-31'&&(!item.valid_to||item.valid_to>='2032-01-01')))
    assert.ok(!report.rules.some(item=>item.valid_from==='2030-01-01'))
    const metaResponse=await request('/admin/pricing/tax-exercises',superhost)
    assert.equal(metaResponse.status,200)
    const meta=(await metaResponse.json()).exercises
    assert.equal(meta.maximum,meta.current+1)
    assert.equal((await request('/admin/pricing/tax-exercises',owner)).status,403)
    const earliestYear=meta.current-15
    const oldDraft=await request('/admin/pricing/tax-rules',superhost,'POST',{...rule,validFrom:`${earliestYear}-01-01`,validTo:`${earliestYear}-12-31`,status:'draft'})
    assert.equal(oldDraft.status,201)
    const updatedMeta=(await (await request('/admin/pricing/tax-exercises',superhost)).json()).exercises
    assert.equal(updatedMeta.minimum,earliestYear)
    assert.equal(updatedMeta.maximum,meta.current+1)
    const registerResponse=await request(`/admin/pricing/tax-register?year=${earliestYear}`,superhost)
    assert.equal(registerResponse.status,200)
    const oldRegister=await registerResponse.json()
    assert.equal(oldRegister.year,earliestYear)
    assert.ok(oldRegister.rules.some(item=>item.valid_from===`${earliestYear}-01-01`))
    assert.ok(oldRegister.rules.every(item=>item.valid_from<=`${earliestYear}-12-31`&&(!item.valid_to||item.valid_to>=`${earliestYear}-01-01`)))
    const modernRegister=await (await request('/admin/pricing/tax-register?year=2030',superhost)).json()
    assert.ok(!modernRegister.rules.some(item=>item.valid_from===`${earliestYear}-01-01`))
    assert.equal((await request('/admin/pricing/tax-register?year=invalid',superhost)).status,400)
    assert.equal((await request('/admin/pricing/tax-register?year=2030',owner)).status,403)
    const oldReport=(await (await request(`/admin/pricing/tax-control?year=${earliestYear}`,superhost)).json()).listings.find(item=>item.id===listing)
    assert.ok(oldReport.rules.every(item=>item.valid_from<=`${earliestYear}-12-31`&&(!item.valid_to||item.valid_to>=`${earliestYear}-01-01`)))
    assert.deepEqual(oldReport.gaps,[{from:`${earliestYear}-01-01`,until:`${earliestYear}-12-31`}])
    // Unclassified rates use the same canonical geography and nightly periods.
    await request(`/listings/${listing}/pricing/taxes`,owner,'PATCH',{...profile,classification:'0'})
    const proportional=await request('/admin/pricing/tax-rules',superhost,'POST',{...rule,stars:0,unclassified:true,amountCentsPerPersonNight:null,percentBps:500,capCentsPerPersonNight:200,status:'validated'})
    assert.equal(proportional.status,201)
    const unclassified=await (await request('/pricing/quote',stranger,'POST',quoteInput)).json()
    assert.equal(unclassified.totals.touristTaxCents,1600)
    // Two administrators cannot concurrently validate overlapping periods.
    const competing=[]
    for(let i=0;i<2;i++){
      const response=await request('/admin/pricing/tax-rules',superhost,'POST',{...rule,commune:'Le Lamentin',status:'draft'})
      assert.equal(response.status,201)
      competing.push((await response.json()).taxRule.id)
    }
    const validations=await Promise.all(competing.map((id)=>request(`/admin/pricing/tax-rules/${id}`,superhost,'PATCH',{status:'validated'})))
    assert.deepEqual(validations.map((response)=>response.status).sort(),[200,409])
  } finally {
    if (api) await new Promise((resolve) => api.close(resolve))
    if (stop) await stop()
    if (pool) await pool.end()
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin.end()
  }
})
