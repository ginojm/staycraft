import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

test('legal entity current API: initial setup, authorization, revisions and invoice preservation', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const database = `staycraft_legal_${randomUUID().replaceAll('-', '')}`
  await admin.connect()
  let pool, api, stop
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${database}`
    const env = { ...process.env, DATABASE_URL: url.href, APP_ENV: 'staging', STRIPE_MODE: 'disabled', ENABLE_STRIPE_PAYMENTS: 'false', ENABLE_PAYOUTS: 'false', ENABLE_CALENDAR_SYNC: 'false', ENABLE_SCHEDULED_MESSAGES: 'false', JWT_SECRET: 'legal_test_only_long_random_placeholder_1234567890', NODE_ENV: 'test', STAYCRAFT_TEST_NO_LISTEN: '1' }
    const migration = spawnSync(process.execPath, ['server/migrate.js'], { env, encoding: 'utf8' })
    assert.equal(migration.status, 0, migration.stderr)
    Object.assign(process.env, env)
    pool = (await import('./db.js')).pool
    const server = await import('./index.js'); stop = server.stopBackgroundTasksForTests
    api = server.app.listen(0, '127.0.0.1'); await new Promise((resolve) => api.once('listening', resolve))
    const base = `http://127.0.0.1:${api.address().port}/api/admin/billing/legal-entities`
    const adminId = randomUUID(), userId = randomUUID(), hostId = randomUUID(), inactiveId = randomUUID()
    for (const [id, role, active] of [[adminId, 'superhost', true], [userId, 'user', true], [hostId, 'host', true], [inactiveId, 'superhost', false]]) {
      await pool.query('INSERT INTO users (id,full_name,email,role,is_active,email_verified_at) VALUES ($1,$2,$3,$4,$5,now())', [id, 'Test isolated', `${id}@example.invalid`, role, active])
    }
    const token = (id) => jwt.sign({ sub: id }, env.JWT_SECRET, { expiresIn: '1h', issuer: 'foyaltoloman-api' })
    const request = (path, method = 'GET', body, id = adminId) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(id ? { authorization: `Bearer ${token(id)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    assert.equal((await request('/current', 'GET', null, null)).status, 401)
    for (const id of [userId, hostId, inactiveId]) assert.equal((await request('/current', 'PATCH', {}, id)).status, 403)
    const empty = await request('/current'); assert.equal(empty.status, 200); assert.deepEqual(await empty.json(), { entity: null, configurationRequired: true, hasScheduledEntity: false })
    const usersApi=`http://127.0.0.1:${api.address().port}/api/admin/users`
    const deleteUser=(target,id=adminId)=>fetch(`${usersApi}/${target}`,{method:'DELETE',headers:{authorization:`Bearer ${token(id)}`}})
    const emptyUser=randomUUID()
    await pool.query("INSERT INTO users (id,full_name,email,role,is_active,email_verified_at) VALUES ($1,'Delete isolated',$2,'user',true,now())",[emptyUser,`${emptyUser}@example.invalid`])
    assert.equal((await deleteUser(emptyUser,userId)).status,403)
    assert.equal((await deleteUser(adminId)).status,409)
    assert.equal((await deleteUser(inactiveId)).status,409)
    assert.equal((await deleteUser('invalid')).status,400)
    assert.equal((await deleteUser(emptyUser)).status,200)
    assert.equal((await deleteUser(emptyUser)).status,404)
    const today = new Date().toISOString().slice(0, 10)
    const hostsApi=`http://127.0.0.1:${api.address().port}/api/admin/hosts`
    const hostsResponse=await fetch(hostsApi,{headers:{authorization:`Bearer ${token(adminId)}`}})
    assert.equal(hostsResponse.status,200)
    const hostOptions=(await hostsResponse.json()).hosts
    for(const id of [adminId,userId,hostId]) assert.ok(hostOptions.some(item=>item.id===id))
    assert.ok(!hostOptions.some(item=>item.id===inactiveId))
    const unverifiedId=randomUUID()
    await pool.query("INSERT INTO users (id,full_name,email,role,is_active) VALUES ($1,'Unverified isolated',$2,'user',true)",[unverifiedId,`${unverifiedId}@example.invalid`])
    const filteredHosts=await (await fetch(hostsApi,{headers:{authorization:`Bearer ${token(adminId)}`}})).json()
    assert.ok(!filteredHosts.hosts.some(item=>item.id===unverifiedId))
    assert.equal((await fetch(hostsApi,{headers:{authorization:`Bearer ${token(hostId)}`}})).status,403)
    const data = { legalName: 'GINOT-IMMO SAS', tradingName: 'FoyalStays', legalForm: 'SAS', registrationNumber: 'TEST ISOLATED', vatNumber: '', addressLine: 'Adresse de test isolé', postalCode: '00000', city: 'Test', country: 'France', vatRegime: 'normal', vatDefaultRateBps: 850, invoicePrefix: 'TEST', validFrom: today, shareCapital: '1000.00', siren: '123456789', siret: '12345678900001', rcs: 'RCS TEST', billingEmail: 'billing@example.invalid', billingPhone: '0000000000', logoUrl: 'https://example.invalid/logo.png', legalNotices: 'Mentions de test uniquement' }
    const missing = await request('/current', 'PATCH', data); assert.equal(missing.status, 409); assert.equal((await missing.json()).code, 'LEGAL_ENTITY_NOT_CONFIGURED')
    const created = await request('', 'POST', data); assert.equal(created.status, 201); const first = (await created.json()).entity
    assert.equal(first.validFrom, today); assert.equal(first.invoicePrefix, 'TEST'); assert.equal(first.siret, data.siret)
    assert.equal((await request('', 'POST', data)).status, 409)
    for (const invalid of [{ ...data, legalName: '' }, { ...data, validFrom: `${today}T00:00:00.000Z` }, { ...data, billingEmail: 'bad' }, { ...data, vatDefaultRateBps: 10001 }, { ...data, siret: '99999999900001' }]) assert.equal((await request('/current', 'PATCH', invalid)).status, 400)
    await pool.query(`INSERT INTO billing_invoices (invoice_number,invoice_type,status,issuer_snapshot,customer_snapshot,total_cents,issued_at) VALUES ('TEST-OLD','final','issued',$1::jsonb,'{}',10850,now())`, [JSON.stringify(first)])
    const sequenceBefore = (await pool.query('SELECT * FROM billing_invoice_sequences')).rows
    const updated = await request('/current', 'PATCH', { ...data, versionNo: first.versionNo, addressLine: 'Nouvelle adresse isolée', legalNotices: 'Mentions modifiées' }); assert.equal(updated.status, 200)
    const revision = (await updated.json()).entity
    assert.equal(revision.versionNo, first.versionNo + 1)
    const reload = (await (await request('/current')).json()).entity
    assert.equal(reload.addressLine, 'Nouvelle adresse isolée'); assert.equal(reload.legalNotices, 'Mentions modifiées'); assert.equal(reload.validFrom, today)
    assert.equal((await request('/current', 'PATCH', { ...data, versionNo: first.versionNo })).status, 409)
    assert.deepEqual((await pool.query("SELECT issuer_snapshot FROM billing_invoices WHERE invoice_number='TEST-OLD'")).rows[0].issuer_snapshot, first)
    assert.deepEqual((await pool.query('SELECT * FROM billing_invoice_sequences')).rows, sequenceBefore)
    assert.equal((await pool.query('SELECT address_line FROM billing_legal_entity_versions WHERE version_no=$1', [first.versionNo])).rows[0].address_line, data.addressLine)
    // Completing company information never implicitly approves a lease or enables payouts.
    const listingId=randomUUID()
    await pool.query(`INSERT INTO listings (id,host_id,title,description,city,region,country,category,price_per_night,cover_image_url,status) VALUES ($1,$2,'Lease test','Isolated','Test','Test','France','Villa',100,'https://example.invalid/test.jpg','published')`,[listingId,hostId])
    const leaseRequest=(path,method='GET',body,id=adminId)=>fetch(`http://127.0.0.1:${api.address().port}/api/admin/billing${path}`,{method,headers:{'content-type':'application/json',authorization:`Bearer ${token(id)}`},...(body?{body:JSON.stringify(body)}:{})})
    const leaseResponse=await leaseRequest('/leases','POST',{listingId,contractReference:'ISOLATED',startsOn:today,variableRentBps:2500,rentBase:'operating_revenue_excluding_vat'})
    assert.equal(leaseResponse.status,201)
    const lease=(await leaseResponse.json()).lease
    assert.equal(lease.legal_validation_status,'pending')
    assert.equal((await deleteUser(hostId)).status,409)
    assert.equal((await pool.query('SELECT id FROM commercial_leases WHERE id=$1',[lease.id])).rowCount,1)
    const approval={legalValidationStatus:'validated',accountingValidationStatus:'validated',bankingValidationStatus:'validated'}
    for(const id of [userId,hostId,inactiveId]) assert.equal((await leaseRequest(`/leases/${lease.id}`,'PATCH',approval,id)).status,403)
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'PATCH',{ownerPayoutsEnabled:true})).status,409)
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'PATCH',{legalValidationStatus:'invalid'})).status,400)
    const readLease=async()=>(await (await leaseRequest('/overview')).json()).leases.find(item=>item.id===lease.id)
    assert.equal((await readLease()).legal_validation_status,'pending')
    // Test-only ciphertext placeholders; no real tax IDs or bank accounts.
    await pool.query(`INSERT INTO account_tax_profiles (user_id,legal_name,tax_id_ciphertext,country) VALUES ($1,'Test owner','isolated-ciphertext','FR')`,[hostId])
    assert.equal((await readLease()).legal_validation_status,'validated')
    assert.equal((await readLease()).accounting_validation_status,'pending')
    // The existing host form records micro-enterprise in the social declaration,
    // not in host_tax_regime. Recognize an explicit existing declaration.
    await pool.query('UPDATE account_tax_profiles SET social_security_micro_enterprise=true,social_security_updated_at=now() WHERE user_id=$1',[hostId])
    assert.equal((await readLease()).accounting_validation_status,'validated')
    await pool.query('UPDATE account_tax_profiles SET social_security_micro_enterprise=false WHERE user_id=$1',[hostId])
    assert.equal((await readLease()).accounting_validation_status,'pending')
    await pool.query("UPDATE account_tax_profiles SET host_tax_regime='reel' WHERE user_id=$1",[hostId])
    assert.equal((await readLease()).accounting_validation_status,'validated')
    assert.equal((await readLease()).banking_validation_status,'pending')
    await pool.query(`INSERT INTO account_payout_methods (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country) VALUES ($1,'Test owner','test-ciphertext','test-ciphertext','1234','1234','FR')`,[userId])
    assert.equal((await readLease()).banking_validation_status,'pending')
    await pool.query(`INSERT INTO account_payout_methods (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country) VALUES ($1,'Test owner','test-ciphertext','test-ciphertext','1234','1234','FR')`,[hostId])
    assert.equal((await readLease()).banking_validation_status,'validated')
    assert.equal((await readLease()).owner_payouts_enabled,false)
    await pool.query("UPDATE account_payout_methods SET status='detached' WHERE user_id=$1",[hostId])
    assert.equal((await readLease()).banking_validation_status,'pending')
    await pool.query("UPDATE account_payout_methods SET status='active' WHERE user_id=$1",[hostId])
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'PATCH',approval)).status,200)
    const persisted=(await (await leaseRequest('/overview')).json()).leases.find(item=>item.id===lease.id)
    for(const field of ['legal_validation_status','accounting_validation_status','banking_validation_status']) assert.equal(persisted[field],'validated')
    assert.equal(persisted.owner_payouts_enabled,false)
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'PATCH',{bankingValidationStatus:'rejected'})).status,200)
    assert.equal((await readLease()).banking_validation_status,'rejected')
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'PATCH',{ownerPayoutsEnabled:true})).status,409)
    const statementId=randomUUID()
    let invoiceId=randomUUID()
    await pool.query(`INSERT INTO billing_invoices (id,invoice_number,invoice_type,status,issuer_snapshot,customer_snapshot) VALUES ($1,'DELETE-TEST','final','draft','{}','{}')`,[invoiceId])
    for(const id of [userId,hostId,inactiveId]) assert.equal((await leaseRequest(`/invoices/${invoiceId}`,'DELETE',null,id)).status,403)
    assert.equal((await leaseRequest('/invoices/invalid','DELETE')).status,400)
    assert.equal((await leaseRequest(`/invoices/${randomUUID()}`,'DELETE')).status,404)
    const seqBeforeDelete=(await pool.query('SELECT * FROM billing_invoice_sequences')).rows
    await pool.query("UPDATE billing_invoices SET status='issued',issued_at=now() WHERE id=$1",[invoiceId])
    assert.equal((await leaseRequest(`/invoices/${invoiceId}`,'DELETE')).status,409)
    await assert.rejects(pool.query("UPDATE billing_invoices SET status='draft',issued_at=NULL WHERE id=$1",[invoiceId]),/immutable/)
    // Issued history cannot be converted back to a draft. Use a distinct draft
    // to exercise the existing draft-only deletion contract.
    invoiceId=randomUUID()
    await pool.query(`INSERT INTO billing_invoices (id,invoice_number,invoice_type,status,issuer_snapshot,customer_snapshot) VALUES ($1,'DELETE-DRAFT-TEST','final','draft','{}','{}')`,[invoiceId])
    assert.equal((await leaseRequest(`/invoices/${invoiceId}`,'DELETE')).status,200)
    assert.equal((await leaseRequest(`/invoices/${invoiceId}`,'DELETE')).status,404)
    assert.deepEqual((await pool.query('SELECT * FROM billing_invoice_sequences')).rows,seqBeforeDelete)
    const attachmentId=randomUUID()
    await pool.query("INSERT INTO scheduled_attachments (id,name,mime,size,data) VALUES ($1,'contract.txt','text/plain',4,decode('dGVzdA==','base64'))",[attachmentId])
    await pool.query('INSERT INTO commercial_lease_attachments (lease_id,attachment_id) VALUES ($1,$2)',[lease.id,attachmentId])
    for(const id of [userId,hostId,inactiveId]) assert.equal((await leaseRequest(`/leases/${lease.id}/documents/${attachmentId}`,'DELETE',null,id)).status,403)
    assert.equal((await leaseRequest(`/leases/${randomUUID()}/documents/${attachmentId}`,'DELETE')).status,404)
    assert.equal((await leaseRequest(`/leases/${lease.id}/documents/${attachmentId}`,'DELETE')).status,204)
    assert.equal((await pool.query('SELECT id FROM commercial_leases WHERE id=$1',[lease.id])).rowCount,1)
    await pool.query(`INSERT INTO owner_revenue_statements (id,owner_id,period_start,period_end,lease_id) VALUES ($1,$2,'2030-01-01','2030-01-31',$3)`,[statementId,hostId,lease.id])
    for(const id of [userId,hostId,inactiveId]) assert.equal((await leaseRequest(`/statements/${statementId}`,'DELETE',null,id)).status,403)
    assert.equal((await leaseRequest(`/statements/not-an-id`,'DELETE')).status,400)
    assert.equal((await leaseRequest(`/statements/${randomUUID()}`,'DELETE')).status,404)
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'DELETE')).status,409)
    for(const status of ['validated','paid']) {
      await pool.query('UPDATE owner_revenue_statements SET status=$2 WHERE id=$1',[statementId,status])
      assert.equal((await leaseRequest(`/statements/${statementId}`,'DELETE')).status,409)
      assert.equal((await pool.query('SELECT id FROM owner_revenue_statements WHERE id=$1',[statementId])).rowCount,1)
    }
    await pool.query("UPDATE owner_revenue_statements SET status='draft' WHERE id=$1",[statementId])
    assert.equal((await leaseRequest(`/statements/${statementId}`,'DELETE')).status,200)
    assert.equal((await leaseRequest(`/statements/${statementId}`,'DELETE')).status,404)
    assert.equal((await leaseRequest(`/leases/${lease.id}`,'DELETE')).status,200)
    assert.equal((await pool.query('SELECT id FROM listings WHERE id=$1',[listingId])).rowCount,1)
    // Accounting exercise filters are server-side, independent and precede old limits.
    const beforeExercises=await (await leaseRequest('/overview')).json()
    const currentYear=beforeExercises.exercises.current,oldYear=currentYear-15
    const closedLease=randomUUID(),openLease=randomUUID(),futureLease=randomUUID()
    for(const [id,from,to] of [[closedLease,`${oldYear}-01-01`,`${oldYear+1}-12-31`],[openLease,`${oldYear+1}-01-01`,null],[futureLease,`${currentYear+1}-01-01`,null]]) {
      const exerciseListing=randomUUID()
      await pool.query(`INSERT INTO listings (id,host_id,title,description,city,region,country,category,price_per_night,cover_image_url,status) VALUES ($1,$2,'Exercise test','Isolated','Test','Test','France','Villa',100,'https://example.invalid/test.jpg','published')`,[exerciseListing,hostId])
      await pool.query(`INSERT INTO commercial_leases (id,listing_id,owner_id,contract_reference,starts_on,ends_on,variable_rent_bps,rent_base) VALUES ($1,$2,$3,'EXERCISE-TEST',$4,$5,2500,'operating_revenue_excluding_vat')`,[id,exerciseListing,hostId,from,to])
    }
    const crossStatement=randomUUID()
    await pool.query(`INSERT INTO owner_revenue_statements (id,owner_id,period_start,period_end,lease_id) VALUES ($1,$2,$3,$4,$5)`,[crossStatement,hostId,`${oldYear}-12-31`,`${oldYear+1}-01-01`,closedLease])
    await pool.query(`INSERT INTO billing_invoices (invoice_number,invoice_type,status,issuer_snapshot,customer_snapshot,created_at)
      SELECT 'EXERCISE-'||i,'final','draft','{}','{}',$1::timestamptz FROM generate_series(1,105) i`,[`${oldYear}-06-01T12:00:00Z`])
    await pool.query(`INSERT INTO billing_invoices (invoice_number,invoice_type,status,issuer_snapshot,customer_snapshot,issued_at,created_at) VALUES ('EXERCISE-ZONE','final','issued','{}','{}',$1,$1)`,[`${currentYear}-01-01T01:00:00Z`])
    const oldResponse=await leaseRequest(`/overview?leaseYear=${oldYear}&statementYear=${oldYear}&invoiceYear=${oldYear}`)
    assert.equal(oldResponse.status,200)
    const oldData=await oldResponse.json()
    assert.equal(oldData.exercises.minimum,oldYear);assert.equal(oldData.exercises.maximum,currentYear+1)
    assert.deepEqual(oldData.leases.map(item=>item.id),[closedLease])
    assert.ok(oldData.supportingLeases.some(item=>item.id===futureLease))
    assert.equal(oldData.invoices.length,105)
    const independentDocuments=await (await leaseRequest(`/overview?leaseYear=current&documentYear=${oldYear}&deletionYear=${currentYear+1}`)).json()
    assert.deepEqual(independentDocuments.documentLeases.map(item=>item.id),[closedLease])
    assert.ok(independentDocuments.deletionLeases.some(item=>item.id===futureLease))
    assert.ok(!independentDocuments.deletionLeases.some(item=>item.id===closedLease))
    assert.ok(!independentDocuments.leases.some(item=>item.id===closedLease))
    assert.ok(!independentDocuments.leases.some(item=>item.id===openLease))
    assert.equal(independentDocuments.filters.documentYear,oldYear)
    assert.equal(independentDocuments.filters.deletionYear,currentYear+1)
    assert.equal((await leaseRequest(`/overview?documentYear=${currentYear+2}`)).status,400)
    assert.equal((await leaseRequest('/overview?deletionYear=invalid')).status,400)
    const inclusiveDocuments=await (await leaseRequest(`/overview?documentYear=${oldYear+1}&deletionYear=${oldYear}`)).json()
    assert.ok(!inclusiveDocuments.documentLeases.some(item=>item.id===closedLease))
    assert.ok(inclusiveDocuments.documentLeases.some(item=>item.id===openLease))
    assert.deepEqual(inclusiveDocuments.deletionLeases.map(item=>item.id),[closedLease])
    assert.ok(oldData.statements.some(item=>item.id===crossStatement))
    const nextData=await (await leaseRequest(`/overview?leaseYear=${oldYear+1}&statementYear=${oldYear+1}&invoiceYear=${currentYear-1}`)).json()
    assert.ok(!nextData.leases.some(item=>item.id===closedLease));assert.ok(nextData.leases.some(item=>item.id===openLease))
    assert.ok(nextData.statements.some(item=>item.id===crossStatement));assert.ok(nextData.invoices.some(item=>item.invoice_number==='EXERCISE-ZONE'))
    const currentData=await (await leaseRequest('/overview?leaseYear=current&statementYear=current&invoiceYear=current')).json()
    assert.equal(currentData.filters.leaseYear,currentYear)
    assert.ok(!currentData.leases.some(item=>item.id===closedLease));assert.ok(!currentData.leases.some(item=>item.id===futureLease))
    assert.ok(!currentData.leases.some(item=>item.id===openLease));assert.ok(!currentData.invoices.some(item=>item.invoice_number==='EXERCISE-ZONE'))
    const futureData=await (await leaseRequest(`/overview?leaseYear=${currentYear+1}`)).json()
    assert.ok(futureData.leases.some(item=>item.id===futureLease))
    const laterOpenLease=await (await leaseRequest(`/overview?leaseYear=${currentYear+1}&documentYear=${currentYear+1}&deletionYear=${currentYear+1}`)).json()
    for(const key of ['leases','documentLeases','deletionLeases']) {
      assert.deepEqual(laterOpenLease[key].map(item=>item.id),[futureLease])
      assert.equal(laterOpenLease[key][0].accounting_year,currentYear+1)
    }
    for(const invalid of ['bad','0',`${currentYear+2}`,'2020.5'])assert.equal((await leaseRequest(`/overview?invoiceYear=${invalid}`)).status,400)
    const clamped=await (await leaseRequest(`/overview?leaseYear=${oldYear-1}`)).json()
    assert.equal(clamped.filters.leaseYear,oldYear)
    assert.deepEqual((await pool.query('SELECT * FROM billing_invoice_sequences')).rows,sequenceBefore)
    assert.deepEqual((await pool.query("SELECT issuer_snapshot FROM billing_invoices WHERE invoice_number='TEST-OLD'")).rows[0].issuer_snapshot,first)
    // A scheduled version must not be modified as if it were the active one.
    await pool.query("UPDATE billing_legal_entity_versions SET valid_from=CURRENT_DATE+30 WHERE version_no=$1", [revision.versionNo])
    assert.equal((await (await request('/current')).json()).entity.versionNo, first.versionNo)
  } finally {
    if (api) await new Promise((resolve) => api.close(resolve))
    if (stop) await stop()
    if (pool) await pool.end()
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
    await admin.end()
  }
})
