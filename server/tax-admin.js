import { z } from 'zod'
import { pool } from './db.js'
import { communes, geographyError, resolveTaxGeography } from './tax-geography.js'
import { fiscalCoverage, fiscalDateColumns, taxRuleMatchesProfile } from './tourist-tax.js'

const schema = z.object({ openEndedReason:z.string().trim().max(2000).nullable().optional(), countryCode:z.string().length(2).default('FR'),region:z.string().trim().max(120).nullable().optional(),department:z.string().trim().max(120).nullable().optional(),commune:z.string().trim().min(1).max(120),codeInsee:z.string().trim().max(20).nullable().optional(),beneficiary:z.string().trim().min(1).max(120),accommodationCategory:z.string().trim().max(120).nullable().optional(),stars:z.number().int().min(0).max(5).nullable().optional(),unclassified:z.boolean().nullable().optional(),amountCentsPerPersonNight:z.number().int().min(0).nullable().optional(),percentBps:z.number().int().min(0).max(10000).nullable().optional(),capCentsPerPersonNight:z.number().int().min(0).nullable().optional(),validFrom:z.iso.date(),validTo:z.iso.date().nullable().optional(),sourceUrl:z.string().url().max(2048).nullable().optional(),status:z.enum(['draft','validated','retired']).default('draft') }).strict()
const columns = {open_ended_reason:'openEndedReason',country_code:'countryCode',region:'region',department:'department',commune:'commune',code_insee:'codeInsee',beneficiary:'beneficiary',accommodation_category:'accommodationCategory',stars:'stars',unclassified:'unclassified',amount_cents_per_person_night:'amountCentsPerPersonNight',percent_bps:'percentBps',cap_cents_per_person_night:'capCentsPerPersonNight',valid_from:'validFrom',valid_to:'validTo',source_url:'sourceUrl',status:'status'}
const asRow = (data) => Object.fromEntries(Object.entries(columns).map(([column,key])=>[column,data[key]??null]))
const asInput = (row) => Object.fromEntries(Object.entries(columns).map(([column,key])=>[key,row[column]]))

export function registerTaxAdmin(app,auth,admin,route) {
  app.get('/api/geography/communes',auth,route(async (_req,res)=>res.json({communes})))
  app.get('/api/admin/pricing/tax-exercises',auth,admin,route(async(_req,res)=>{
    const exercises=(await pool.query(`SELECT EXTRACT(YEAR FROM (CURRENT_TIMESTAMP AT TIME ZONE 'America/Martinique'))::int AS current,
      EXTRACT(YEAR FROM COALESCE(min(valid_from),(CURRENT_TIMESTAMP AT TIME ZONE 'America/Martinique')::date))::int AS minimum FROM tourist_tax_rules`)).rows[0]
    exercises.maximum=exercises.current+1
    exercises.minimum=Math.min(exercises.minimum,exercises.maximum)
    res.json({exercises})
  }))
  app.get('/api/admin/pricing/tax-control',auth,admin,route(async(req,res)=>{
    const year=z.coerce.number().int().min(2000).max(2100).parse(req.query.year??new Date().getFullYear())
    const rules=(await pool.query(`SELECT t.*, ${fiscalDateColumns('t')} FROM tourist_tax_rules t ORDER BY t.valid_from,t.id`)).rows
    const listings=(await pool.query('SELECT l.id,l.title,l.city,p.* FROM listings l LEFT JOIN listing_tax_profiles p ON p.listing_id=l.id WHERE l.status <> \'archived\' ORDER BY l.title')).rows
    const control=listings.map((item)=>{
      const anomalies=[]
      if(!item.listing_id) anomalies.push('Profil fiscal absent.')
      if(!item.enabled) anomalies.push('Taxe de séjour non activée.')
      const geo=geographyError(item);if(geo)anomalies.push(geo)
      const applicable=rules.filter((rule)=>taxRuleMatchesProfile(rule,item)&&(!item.tax_rule_id||rule.id===item.tax_rule_id)&&rule.valid_from<=`${year}-12-31`&&(!rule.valid_to||rule.valid_to>=`${year}-01-01`))
      const coverage=fiscalCoverage(applicable,item,`${year}-01-01`,`${year}-12-31`)
      if(coverage.gaps.length)anomalies.push('Périodes sans tarif validé.')
      if(coverage.conflicts.length)anomalies.push('Tarifs validés concurrents.')
      return {id:item.id,hasTaxProfile:!!item.listing_id,title:item.title,commune:item.commune||item.city,codeInsee:item.code_insee,classification:item.accommodation_category==='palace'?'palace':String(item.stars??0),enabled:!!item.enabled,rules:applicable.map(({id,valid_from,valid_to,status})=>({id,valid_from,valid_to,status})),...coverage,anomalies}
    })
    res.json({year,listings:control})
  }))
  app.get('/api/admin/pricing/tax-register',auth,admin,route(async(req,res)=>{
    const year=z.coerce.number().int().min(2000).max(2100).parse(req.query.year??new Date().getFullYear())
    const rules=(await pool.query(`SELECT t.*, ${fiscalDateColumns('t')} FROM tourist_tax_rules t
      WHERE t.valid_from<=make_date($1,12,31) AND (t.valid_to IS NULL OR t.valid_to>=make_date($1,1,1))
      ORDER BY t.valid_from DESC,t.created_at DESC,t.id`,[year])).rows
    res.json({year,rules})
  }))
  const save=(updating)=>route(async(req,res)=>{
    if(updating&&!z.uuid().safeParse(req.params.ruleId).success)return res.status(400).json({error:'Identifiant invalide.'})
    const client=await pool.connect()
    try{
      await client.query('BEGIN')
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('staycraft:tourist-tax-rules',0))")
      const previous=updating?(await client.query(`SELECT t.*, ${fiscalDateColumns('t')} FROM tourist_tax_rules t WHERE id=$1 FOR UPDATE`,[req.params.ruleId])).rows[0]:null
      if(updating&&!previous){await client.query('ROLLBACK');return res.status(404).json({error:'Règle fiscale introuvable.'})}
      if(previous&&previous.status!=='draft'){await client.query('ROLLBACK');return res.status(409).json({error:'Un tarif validé est historisé. Créez une nouvelle période.'})}
      const data=resolveTaxGeography(schema.parse(updating?{...asInput(previous),...schema.partial().parse(req.body)}:req.body))
      if(data.validTo&&data.validTo<data.validFrom)throw Object.assign(new Error('La fin de validité précède le début.'),{statusCode:400})
      if(!data.validTo&&!data.openEndedReason)throw Object.assign(new Error('Justifiez l’absence de date de fin dans la source réglementaire.'),{statusCode:400})
      if(!data.sourceUrl)throw Object.assign(new Error('Source officielle obligatoire.'),{statusCode:400})
      if(data.amountCentsPerPersonNight==null&&data.percentBps==null)throw Object.assign(new Error('Montant ou pourcentage obligatoire.'),{statusCode:400})
      if(data.unclassified&&(data.percentBps<100||data.percentBps>500||data.capCentsPerPersonNight==null))throw Object.assign(new Error('Taux proportionnel de 1 à 5 % et plafond officiel obligatoires.'),{statusCode:400})
      const row=asRow(data)
      const other=(await client.query(`SELECT t.*, ${fiscalDateColumns('t')} FROM tourist_tax_rules t WHERE status='validated' AND country_code=$1 AND ($2::uuid IS NULL OR id<>$2::uuid)`,[data.countryCode,previous?.id??null])).rows
      const overlapping=other.filter((rule)=>taxRuleMatchesProfile(rule,row)&&rule.valid_from<=(data.validTo??'9999-12-31')&&(!rule.valid_to||rule.valid_to>=data.validFrom))
      if(data.status==='validated'&&overlapping.length){await client.query('ROLLBACK');return res.status(409).json({error:'Périodes concurrentes : un tarif validé couvre déjà cette commune et ce classement.',ruleIds:overlapping.map((rule)=>rule.id)})}
      const keys=Object.keys(columns),values=keys.map((key)=>row[key])
      let result
      if(previous)result=await client.query(`UPDATE tourist_tax_rules SET ${keys.map((key,i)=>`${key}=$${i+1}`).join(',')} WHERE id=$${keys.length+1} RETURNING *`,[...values,previous.id])
      else result=await client.query(`INSERT INTO tourist_tax_rules (${keys.join(',')},created_by) VALUES (${values.map((_,i)=>`$${i+1}`).join(',')},$${keys.length+1}) RETURNING *`,[...values,req.userId])
      await client.query("INSERT INTO pricing_configuration_history(entity_type,entity_id,changed_by,before_state,after_state) VALUES('tax_rule',$1,$2,$3::jsonb,$4::jsonb)",[result.rows[0].id,req.userId,JSON.stringify(previous),JSON.stringify(result.rows[0])])
      await client.query('COMMIT')
      const saved=result.rows[0]
      res.status(previous?200:201).json({taxRule:{...saved,valid_from:data.validFrom,valid_to:data.validTo??null},warnings:[...(data.validFrom===data.validTo?['Période valable une seule journée.']:[]),...(overlapping.length?['Ce brouillon chevauche un tarif validé.']:[])]})
    }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
  })
  app.post('/api/admin/pricing/tax-rules',auth,admin,save(false))
  app.patch('/api/admin/pricing/tax-rules/:ruleId',auth,admin,save(true))
}
