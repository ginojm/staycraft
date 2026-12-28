import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

for (const timezone of ['UTC','America/Martinique']) {
  test(`fiscal DATE PostgreSQL 17 and local Date adapter in ${timezone}`, {skip:!process.env.TEST_DATABASE_URL},()=>{
    const source=`
      import assert from 'node:assert/strict';
      import pg from 'pg';
      import {fiscalDate,selectTouristTaxRule,fiscalCoverage,fiscalDateColumns} from './server/tourist-tax.js';
      const client=new pg.Client({connectionString:process.env.TEST_DATABASE_URL});await client.connect();
      try {
        const {rows:[raw]}=await client.query("SELECT DATE '2026-12-27' AS valid_from, DATE '2026-12-27' AS valid_to");
        assert.ok(raw.valid_from instanceof Date);
        assert.equal(fiscalDate(raw.valid_from),'2026-12-27');
        const {rows:[iso]}=await client.query("SELECT "+fiscalDateColumns('t')+" FROM (SELECT DATE '2026-12-27' AS valid_from, DATE '2026-12-27' AS valid_to) t");
        assert.deepEqual(iso,{valid_from:'2026-12-27',valid_to:'2026-12-27'});
        const profile={country_code:'FR',code_insee:'97209',commune:'Fort-de-France',stars:3,accommodation_category:'meuble'};
        const base={...profile,id:'rule',unclassified:false,status:'validated',amount_cents_per_person_night:200};
        assert.equal(selectTouristTaxRule([{...base,...raw}],profile,'2026-12-27').id,'rule');
        assert.equal(selectTouristTaxRule([{...base,...iso}],profile,'2026-12-27').id,'rule');
        assert.throws(()=>selectTouristTaxRule([{...base,...iso}],profile,'2026-12-28'),/aucun tarif/);
        assert.equal(selectTouristTaxRule([{...base,valid_from:'2026-01-01',valid_to:'2026-12-31'}],profile,'2026-12-31').id,'rule');
        assert.equal(selectTouristTaxRule([{...base,valid_from:'2026-01-01',valid_to:null}],profile,'2030-01-01').id,'rule');
        assert.throws(()=>selectTouristTaxRule([{...base,valid_from:'2026-01-01',valid_to:null},{...base,id:'other',valid_from:'2026-12-27',valid_to:null}],profile,'2026-12-27'),/concurrents/);
        assert.throws(()=>selectTouristTaxRule([{...base,valid_from:'2026-01-01',valid_to:null}],{...profile,code_insee:'97200'},'2026-12-27'),/INSEE/);
        assert.deepEqual(fiscalCoverage([{...base,...iso}],profile,'2026-12-26','2026-12-28').gaps,[{from:'2026-12-26',until:'2026-12-26'},{from:'2026-12-28',until:'2026-12-28'}]);
        assert.throws(()=>fiscalDate('2026-02-30'),/invalide/);
      } finally {await client.end()}
    `
    const result=spawnSync(process.execPath,['--input-type=module','-e',source],{env:{...process.env,TZ:timezone},encoding:'utf8'})
    assert.equal(result.status,0,result.stderr||result.stdout)
  })
}
