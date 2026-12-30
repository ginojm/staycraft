import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import rateLimit from 'express-rate-limit'
import { pool } from './db.js'
import { payoutVerificationConfig, verificationExecutionAllowed } from './payout-verification-config.js'
import { isDirectPayout, stripeVerificationProvider } from './payout-verification-provider.js'
import { isAuthorizedPayoutBeneficiary, payoutVerificationAccess, payoutVerificationUser } from './payout-verification-access.js'
import { superhostRole } from './config.js'

const uuid=z.string().uuid()
const problem=(code,message,status=409)=>Object.assign(new Error(message),{code,status})
const audit=(db,id,actor,action,details={})=>db.query('INSERT INTO payout_verification_audit (test_id,actor_id,action,details) VALUES ($1,$2,$3,$4)',[id,actor,action,JSON.stringify(details)])
export const safeTest=row=>row?Object.fromEntries(['id','superhost_id','bank_account_id','bank_last4','provider','payout_mode','amount_cents','currency','statement_descriptor','status','environment','provider_payout_id','provider_status','requested_at','completed_at','succeeded_at','success_locked_at','failure_code','failure_message','fee_cents','reconciliation_status'].map(key=>[key,row[key]])):null

export function createPayoutVerificationService({db=pool,config=payoutVerificationConfig(),getProvider,notify=async()=>false}={}) {
  const provider=()=>getProvider()
  async function snapshot(userId) {
    const bank=(await db.query("SELECT id,user_id,holder_name,iban_last4,bic_last4,bank_country,updated_at FROM account_payout_methods WHERE user_id=$1 AND status='active' ORDER BY is_default DESC,created_at DESC LIMIT 1",[userId])).rows[0]||null
    const permission=(await db.query('SELECT * FROM payout_verification_permissions WHERE superhost_id=$1 AND environment=$2',[userId,config.environment])).rows[0]||null
    const test=(await db.query('SELECT * FROM payout_verification_tests WHERE superhost_id=$1 AND environment=$2',[userId,config.environment])).rows[0]||null
    return {bank,permission,test}
  }
  async function start(userId,{simulation=false,outcome='success',authIssuedAt,retry=false,approvedBy=null}={}) {
    if(simulation&&config.environment==='production')throw problem('SIMULATION_FORBIDDEN','La simulation est interdite sur la base de production.',403)
    if(!simulation&&!verificationExecutionAllowed(config))throw problem('EXECUTION_DISABLED','Le virement de vérification est désactivé : contrôlez son autorisation dédiée, les paiements Stripe, le mode Stripe, les fonds propres, les approbateurs et le plafond.',503)
    if(!simulation&&(!Number.isFinite(authIssuedAt)||Date.now()/1000-authIssuedAt>300||authIssuedAt>Date.now()/1000+30))throw problem('RECENT_AUTH_REQUIRED','Reconnectez-vous avant cette opération financière (session de moins de 5 minutes requise).',401)
    const client=await db.connect();let test,permission,bank
    try {
      await client.query('BEGIN')
      await client.query("SELECT pg_advisory_xact_lock(hashtext('payout-verification-budget'))")
      const owner=(await client.query('SELECT id,role,is_active,email_verified_at FROM users WHERE id=$1 FOR KEY SHARE',[userId])).rows[0]
      if(!payoutVerificationAccess(owner,config).canViewOwn)throw problem('FORBIDDEN','Profil Superhôte actif et vérifié requis.',403)
      const reviewer=retry?await payoutVerificationUser(client,approvedBy):null
      if(retry&&!payoutVerificationAccess(reviewer,config).canAuthorizeRetry)throw problem('FORBIDDEN','Autorisation administrative explicite requise.',403)
      const previous=(await client.query('SELECT * FROM payout_verification_tests WHERE superhost_id=$1 AND environment=$2 FOR UPDATE',[userId,config.environment])).rows[0]
      if(previous&&(!retry||previous.status!=='FAILED'||previous.failure_code!=='PRECHECK_FAILED'||previous.success_locked_at||previous.provider_transfer_id||previous.provider_payout_id))throw problem('ALREADY_REQUESTED','Une demande existe déjà. Aucun nouvel envoi n’est autorisé ; utilisez le rapprochement.')
      if(retry&&(!previous||simulation))throw problem('RETRY_FORBIDDEN','Nouvelle tentative non autorisée.')
      bank=(await client.query("SELECT * FROM account_payout_methods WHERE user_id=$1 AND status='active' ORDER BY is_default DESC,created_at DESC LIMIT 1 FOR UPDATE",[userId])).rows[0]
      if(!bank)throw problem('BANK_MISSING','Ajoutez d’abord un compte bancaire dans Mon compte → Paiements et versements.')
      permission=(await client.query('SELECT * FROM payout_verification_permissions WHERE superhost_id=$1 AND environment=$2 FOR UPDATE',[userId,config.environment])).rows[0]
      if(previous&&previous.bank_account_id!==bank.id)throw problem('BANK_CHANGED','Le compte bénéficiaire a changé. Contrôle administratif obligatoire ; aucune relance automatique.')
      if(!simulation) {
        const approver=await payoutVerificationUser(client,permission?.approved_by)
        if(!isAuthorizedPayoutBeneficiary({user:owner,bank,permission,approver},config))throw problem('NOT_AUTHORIZED','Ce bénéficiaire et ce compte bancaire doivent être explicitement autorisés par la plateforme.',403)
        const reserved=(await client.query("SELECT count(*)::int AS count FROM payout_verification_tests WHERE environment=$1 AND provider='stripe'",[config.environment])).rows[0].count
        if((reserved+(previous?0:1))*(50+config.maxFeeCents)>config.budgetCents)throw problem('BUDGET_EXCEEDED','Plafond global des virements de vérification atteint.')
      }
      const id=previous?.id||randomUUID()
      if(previous) {
        test=(await client.query(`UPDATE payout_verification_tests SET status='PROCESSING',failure_code=NULL,failure_message=NULL,attempt=attempt+1,idempotency_key=$2,requested_at=now(),updated_at=now() WHERE id=$1 RETURNING *`,[id,`payout-verification:${config.environment}:${id}:attempt-${previous.attempt+1}`])).rows[0]
        await audit(client,id,approvedBy,'retry_authorized',{previousIdempotencyKey:previous.idempotency_key,reason:'No transfer or payout call was made; previous precheck failed.'})
      } else test=(await client.query(`INSERT INTO payout_verification_tests (id,superhost_id,bank_account_id,bank_last4,provider,provider_account_id,provider_bank_id,status,environment,idempotency_key,funding_account,accounting_policy_reference)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'PROCESSING',$8,$9,$10,$11) RETURNING *`,[id,userId,bank.id,bank.iban_last4,simulation?'simulation':'stripe',permission?.provider_account_id||null,permission?.provider_bank_id||null,config.environment,`payout-verification:${config.environment}:${id}`,permission?.funding_account||null,permission?.accounting_policy_reference||null])).rows[0]
      if(previous)await audit(client,id,approvedBy,'beneficiary_scope_reviewed',{previousMode:previous.payout_mode,previousAccount:previous.provider_account_id,mode:permission.payout_mode})
      test=(await client.query(`UPDATE payout_verification_tests SET payout_mode=$2,provider_account_id=$3,provider_bank_id=$4,bank_fingerprint=$5,bank_review_reference=$6,funding_account=$7,accounting_policy_reference=$8 WHERE id=$1 RETURNING *`,[id,permission?.payout_mode||'STRIPE_CONNECT',permission?.provider_account_id||null,permission?.provider_bank_id||null,permission?.bank_fingerprint||null,permission?.bank_review_reference||null,permission?.funding_account||null,permission?.accounting_policy_reference||null])).rows[0]
      await audit(client,id,userId,'requested',{simulation})
      await client.query('COMMIT')
    }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    if(simulation) {
      if(outcome==='failure')await db.query("UPDATE payout_verification_tests SET status='FAILED',failure_code='SIMULATED_FAILURE',failure_message='Échec simulé, aucun fonds déplacé.',completed_at=now() WHERE id=$1",[test.id])
      else if(outcome==='uncertain')await db.query("UPDATE payout_verification_tests SET status='RECONCILIATION_REQUIRED',failure_code='SIMULATED_TIMEOUT' WHERE id=$1",[test.id])
      else await applyPayout(test,{id:`simulation_${test.id}`,amount:50,currency:'eur',status:'paid',livemode:false,destination:test.provider_bank_id,metadata:{payoutVerificationId:test.id},statement_descriptor:'FOYALSTAYS.FR'},`simulation_${test.id}`)
      return safeTest((await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[test.id])).rows[0])
    }
    let remoteStarted=false
    try {
      const adapter=provider()
      await adapter.check(permission,bank)
      // Persist PROCESSING before any external write. A timeout is never retried automatically.
      remoteStarted=true
      if(!isDirectPayout(test)) {
        const transfer=await adapter.transfer(test)
        if(!transfer?.id)throw problem('TRANSFER_UNCERTAIN','Résultat du transfert incertain.')
        await db.query('UPDATE payout_verification_tests SET provider_transfer_id=$2,updated_at=now() WHERE id=$1',[test.id,transfer.id])
      }
      const payout=await adapter.payout(test)
      if(!payout?.id)throw problem('PAYOUT_UNCERTAIN','Résultat du virement incertain.')
      await db.query("UPDATE payout_verification_tests SET provider_payout_id=$2,status=CASE WHEN status='PROCESSING' THEN 'PENDING' ELSE status END,provider_status=$3,updated_at=now() WHERE id=$1",[test.id,payout.id,payout.status])
      // A successful HTTP response is not proof of settlement: only authenticated
      // webhook/retrieval below can produce SUCCEEDED.
      await audit(db,test.id,userId,'submitted')
    }catch(error){
      const rejectedAmount=remoteStarted&&(error.param==='amount'||error.code==='amount_too_small')
      const rejectedDescriptor=remoteStarted&&error.param==='statement_descriptor'
      const failureCode=rejectedAmount?'PAYOUT_AMOUNT_REJECTED':rejectedDescriptor?'PAYOUT_DESCRIPTOR_REJECTED':remoteStarted?'PROVIDER_RESULT_UNCERTAIN':'PRECHECK_FAILED'
      const failureMessage=rejectedAmount?'Le prestataire refuse le montant fixe de 0,50 EUR. Aucun montant ne sera augmenté ; rapprochement des fonds obligatoire.':rejectedDescriptor?'Le prestataire refuse le libellé FOYALSTAYS.FR. Aucun libellé ne sera remplacé ; rapprochement des fonds obligatoire.':remoteStarted?'Résultat incertain : rapprochement obligatoire, aucun nouvel envoi.':error.precheck?error.message:'Contrôle préalable refusé. Vérifiez le compte Stripe, la banque, le solde et le prestataire.'
      await db.query("UPDATE payout_verification_tests SET status=$2,failure_code=$3,failure_message=$4,reconciliation_status=$5,updated_at=now() WHERE id=$1 AND success_locked_at IS NULL",[test.id,remoteStarted?'RECONCILIATION_REQUIRED':'FAILED',failureCode,failureMessage,remoteStarted?'review_required':'pending'])
      await audit(db,test.id,userId,remoteStarted?'uncertain':'precheck_failed',{code:remoteStarted?'PROVIDER_RESULT_UNCERTAIN':'PRECHECK_FAILED'})
    }
    return safeTest((await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[test.id])).rows[0])
  }
  async function applyPayout(test,payout,eventId=null) {
    if(payout.amount!==50||payout.currency!=='eur'||payout.livemode!==(config.environment==='production')||payout.metadata?.payoutVerificationId!==test.id||payout.destination!==test.provider_bank_id||!payout.id||payout.statement_descriptor!=='FOYALSTAYS.FR')throw problem('PAYOUT_MISMATCH','Le résultat du prestataire ne correspond pas au virement attendu.')
    const client=await db.connect()
    try {
      await client.query('BEGIN')
      const current=(await client.query('SELECT * FROM payout_verification_tests WHERE id=$1 FOR UPDATE',[test.id])).rows[0]
      if(current.provider_payout_id&&current.provider_payout_id!==payout.id)throw problem('PAYOUT_MISMATCH','Référence de virement inattendue.')
      if(eventId){const inserted=await client.query('INSERT INTO payout_verification_events (event_id,test_id,event_type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING event_id',[eventId,test.id,payout.status]);if(!inserted.rowCount){await client.query('COMMIT');return}}
      let next=current.status
      if(payout.status==='paid'&&current.status!=='REVERSED')next='SUCCEEDED'
      else if(['failed','canceled'].includes(payout.status))next=current.success_locked_at?'REVERSED':'FAILED'
      else if(!current.success_locked_at&&!['FAILED','REVERSED'].includes(current.status))next='PENDING'
      const fee=typeof payout.balance_transaction==='object'?payout.balance_transaction?.fee:null
      const matched=next==='SUCCEEDED'&&Number.isInteger(fee)&&fee>=0&&fee<=config.maxFeeCents
      await client.query(`UPDATE payout_verification_tests SET status=$2,provider_payout_id=$3,provider_status=$4,
        succeeded_at=CASE WHEN $2='SUCCEEDED' THEN COALESCE(succeeded_at,now()) ELSE succeeded_at END,
        success_locked_at=CASE WHEN $2='SUCCEEDED' THEN COALESCE(success_locked_at,now()) ELSE success_locked_at END,
        completed_at=CASE WHEN $2 IN ('SUCCEEDED','FAILED','REVERSED') THEN now() ELSE completed_at END,
        fee_cents=$5,reconciliation_status=$6,updated_at=now(),failure_code=CASE WHEN $2='REVERSED' THEN 'FUNDS_RETURNED' WHEN $2='FAILED' THEN 'PROVIDER_FAILED' ELSE NULL END,
        failure_message=CASE WHEN $2='REVERSED' THEN 'Fonds retournés après versement. Contrôle administratif obligatoire.' WHEN $2='FAILED' THEN 'Échec confirmé par le prestataire.' ELSE NULL END WHERE id=$1`,[test.id,next,payout.id,payout.status,Number.isInteger(fee)?fee:null,matched?'matched':next==='REVERSED'||Number.isInteger(fee)&&fee>config.maxFeeCents?'review_required':'pending'])
      if(test.provider==='stripe'&&next==='SUCCEEDED') {
        await client.query(`INSERT INTO financial_transactions (kind,amount_cents,status,idempotency_key,metadata) VALUES ('adjustment',-50,'posted',$1,$2) ON CONFLICT (idempotency_key) DO NOTHING`,[`payout-verification:${test.id}`,JSON.stringify({category:isDirectPayout(test)?'Virement interne Stripe → banque GINOT-IMMO SAS':'Vérification bancaire – Virement de test',movementType:isDirectPayout(test)?'internal_transfer':'third_party_verification',payoutMode:test.payout_mode,sourceStripeAccount:test.provider_account_id,destinationBankAccount:test.bank_account_id,testId:test.id,beneficiaryId:test.superhost_id,fundingAccount:test.funding_account,accountingPolicyReference:test.accounting_policy_reference,providerReference:payout.id,vatTreatment:'requires_approved_policy'})])
        if(Number.isInteger(fee)&&fee>0)await client.query(`INSERT INTO financial_transactions (kind,amount_cents,status,idempotency_key,metadata) VALUES ('adjustment',$1,'posted',$2,$3) ON CONFLICT (idempotency_key) DO NOTHING`,[-fee,`payout-verification-fee:${test.id}`,JSON.stringify({category:'Frais de vérification bancaire',testId:test.id,accountingPolicyReference:test.accounting_policy_reference})])
      }
      if(next==='SUCCEEDED'&&!current.notification_id) {
        const notification=(await client.query("INSERT INTO notifications (user_id,kind,payload) VALUES ($1,'payout_verification',$2) RETURNING id",[test.superhost_id,JSON.stringify({title:'Confirmation de votre virement de vérification',message:`${test.provider==='simulation'?'SIMULATION — ':''}Votre virement de vérification de 0,50 € a été déclaré effectué par notre prestataire de paiement. Libellé demandé : FOYALSTAYS.FR. Vous pouvez désormais consulter le statut de vos virements depuis votre espace Superhôte.`,testId:test.id})])).rows[0]
        await client.query('UPDATE payout_verification_tests SET notification_id=$2 WHERE id=$1',[test.id,notification.id])
      }
      if(next==='REVERSED'&&current.status!=='REVERSED') {
        await client.query("INSERT INTO notifications (user_id,kind,payload) SELECT id,'payout_verification_alert',$1 FROM users WHERE role=$3 AND is_active AND email_verified_at IS NOT NULL AND id::text=ANY($2::text[])",[JSON.stringify({title:'Virement de vérification retourné',testId:test.id,message:'Rapprochement bancaire requis. Le droit au test reste verrouillé.'}),config.approvers,superhostRole])
        if(test.provider==='stripe')await client.query(`INSERT INTO financial_transactions (kind,amount_cents,status,idempotency_key,metadata) VALUES ('adjustment',50,'posted',$1,$2) ON CONFLICT DO NOTHING`,[`payout-verification-return:${test.id}`,JSON.stringify({category:isDirectPayout(test)?'Retour de virement interne Stripe → banque':'Retour de vérification bancaire',movementType:isDirectPayout(test)?'internal_transfer_return':'third_party_verification_return',payoutMode:test.payout_mode,testId:test.id,providerReference:payout.id,accountingPolicyReference:test.accounting_policy_reference})])
      }
      await audit(client,test.id,null,'provider_status',{status:next})
      await client.query('COMMIT')
    }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    await deliverNotice(test.id)
  }
  async function deliverNotice(id) {
    const claimed=(await db.query("UPDATE payout_verification_tests SET email_status='sending' WHERE id=$1 AND status='SUCCEEDED' AND email_status='not_sent' RETURNING superhost_id,provider",[id])).rows[0]
    if(!claimed)return
    try {const sent=await notify(claimed.superhost_id,claimed.provider==='simulation');await db.query('UPDATE payout_verification_tests SET email_status=$2 WHERE id=$1',[id,sent?'sent':'uncertain'])}
    catch {await db.query("UPDATE payout_verification_tests SET email_status='uncertain' WHERE id=$1",[id])}
  }
  async function reconcile(userId) {
    const {test}=await snapshot(userId)
    if(!test)throw problem('NOT_FOUND','Aucun virement à rapprocher.',404)
    if(test.provider==='simulation')return safeTest(test)
    if(!['production','staging'].includes(config.environment)||config.stripeMode!==(config.environment==='production'?'live':'test'))throw problem('ENVIRONMENT_MISMATCH','Le rapprochement doit utiliser le même environnement Stripe.',503)
    const adapter=provider()
    const payout=test.provider_payout_id?await adapter.retrieve(test):await adapter.find(test)
    if(!payout){await db.query("UPDATE payout_verification_tests SET status='RECONCILIATION_REQUIRED',reconciliation_status='review_required' WHERE id=$1 AND success_locked_at IS NULL",[test.id]);throw problem('RECONCILIATION_REQUIRED','Aucun versement identifié de façon certaine. Aucun nouvel envoi ne sera effectué.')}
    await applyPayout(test,payout)
    return safeTest((await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[test.id])).rows[0])
  }
  async function webhook(event) {
    if(!['payout.created','payout.updated','payout.paid','payout.failed','payout.canceled'].includes(event.type))return false
    const id=event.data?.object?.metadata?.payoutVerificationId
    if(!uuid.safeParse(id).success)return false
    const test=(await db.query('SELECT * FROM payout_verification_tests WHERE id=$1',[id])).rows[0]
    const accountMatches=test&&(isDirectPayout(test)?!event.account||event.account===test.provider_account_id:event.account===test.provider_account_id)
    if(!test||test.provider!=='stripe'||test.environment!==config.environment||!accountMatches||event.livemode!==(config.environment==='production')||event.data.object.amount!==50||event.data.object.currency!=='eur'||event.data.object.destination!==test.provider_bank_id)throw problem('EVENT_MISMATCH','Événement bancaire non conforme.',400)
    // Retrieve authoritative current state: webhook arrival order is not state order.
    const payout=await provider().retrieve({...test,provider_payout_id:event.data.object.id})
    await applyPayout(test,payout,event.id)
    return true
  }
  return {snapshot,start,reconcile,webhook,applyPayout}
}

export function registerPayoutVerification(app,auth,admin,route,{getStripe,notify}={}) {
  const config=payoutVerificationConfig()
  const service=createPayoutVerificationService({config,getProvider:()=>stripeVerificationProvider(getStripe(),config),notify})
  const guard=async(req,res,next)=>{
    req.payoutUser=await payoutVerificationUser(pool,req.userId)
    req.payoutAccess=payoutVerificationAccess(req.payoutUser,config)
    if(!req.payoutAccess.canViewOwn)return res.status(403).json({error:'Profil Superhôte actif et vérifié requis.'})
    next()
  }
  const administrative=capability=>(req,res,next)=>req.payoutAccess[capability]?next():res.status(403).json({error:'Cette opération est réservée aux administrateurs ou responsables explicitement habilités.',code:'PAYOUT_ADMIN_FORBIDDEN'})
  const limited=rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:'draft-8',legacyHeaders:false,keyGenerator:req=>req.userId,message:{error:'Trop de tentatives de vérification bancaire.'}})
  const wrap=fn=>route(async(req,res)=>{try {await fn(req,res)}catch(error){if(error.status)return res.status(error.status).json({error:error.message,code:error.code});throw error}})
  app.get('/api/admin/payout-verification',auth,admin,route(guard),wrap(async(req,res)=>{
    const {bank,permission,test}=await service.snapshot(req.userId)
    const approver=await payoutVerificationUser(pool,permission?.approved_by)
    const authorized=isAuthorizedPayoutBeneficiary({user:req.payoutUser,bank,permission,approver},config)
    const reasons=[]
    if(test?.success_locked_at)reasons.push('Le test a déjà été effectué. Le droit au virement reste définitivement verrouillé.')
    else if(test)reasons.push('Une demande existe déjà. Consultez son statut ou effectuez un rapprochement ; aucun nouvel envoi automatique.')
    if(!bank)reasons.push('Compte bancaire manquant : renseignez votre propre compte dans Mon compte → Paiements et versements.')
    if(!authorized)reasons.push('Vous ne disposez pas d’une autorisation bancaire explicite valide pour ce compte bénéficiaire.')
    if(!permission?.provider_account_id||!permission?.provider_bank_id)reasons.push('Aucun compte Stripe et compte bancaire externe ne sont rattachés.')
    if(!verificationExecutionAllowed(config))reasons.push('Le virement de test est désactivé : son autorisation dédiée, les paiements Stripe et la politique de financement doivent être validés. ENABLE_PAYOUTS reste réservé aux versements ordinaires.')
    res.json({currentUserId:req.userId,canApprove:req.payoutAccess.canApprove,canSupervise:req.payoutAccess.canSupervise,canAuthorizeRetry:req.payoutAccess.canAuthorizeRetry,bank,providerAccount:permission?{id:permission.provider_account_id,mode:permission.payout_mode,status:!authorized?'À vérifier':permission.provider_verified_at?'Vérifié':'Rattaché',authorized,updatedAt:permission.provider_verified_at||permission.approved_at}:null,test:safeTest(test),bankChanged:!!test&&test.bank_account_id!==bank?.id,environment:config.environment,canExecute:verificationExecutionAllowed(config)&&authorized&&!test,canSimulate:config.environment!=='production'&&!test,amountCents:50,currency:'EUR',descriptor:'FOYALSTAYS.FR',eligibility:reasons[0]||'Contrôles du prestataire requis avant exécution',eligibilityReasons:reasons})
  }))
  app.get('/api/admin/payout-verification/principal-account',auth,admin,route(guard),administrative('canApprove'),wrap(async(_req,res)=>{
    if(!['test','live'].includes(config.stripeMode))throw problem('PROVIDER_DISABLED','Stripe est désactivé : rattachement au compte principal indisponible.',503)
    try {res.json(await stripeVerificationProvider(getStripe(),config).principalInfo())}
    catch(error){throw problem(error.precheck?error.code:'PRINCIPAL_ACCOUNT_UNAVAILABLE',error.precheck?error.message:'Impossible de lire le compte Stripe principal. Aucun rattachement ni virement effectué.',503)}
  }))
  app.post('/api/admin/payout-verification',auth,admin,route(guard),limited,wrap(async(req,res)=>{z.object({}).strict().parse(req.body);res.status(201).json({test:await service.start(req.userId,{authIssuedAt:req.authIssuedAt})})}))
  app.post('/api/admin/payout-verification/simulate',auth,admin,route(guard),limited,wrap(async(req,res)=>{const input=z.object({outcome:z.enum(['success','failure','uncertain']).default('success')}).strict().parse(req.body);res.status(201).json({test:await service.start(req.userId,{simulation:true,outcome:input.outcome})})}))
  app.post('/api/admin/payout-verification/reconcile',auth,admin,route(guard),limited,wrap(async(req,res)=>{z.object({}).strict().parse(req.body);res.json({test:await service.reconcile(req.userId)})}))
  app.post('/api/admin/payout-verification/check',auth,admin,route(guard),limited,wrap(async(req,res)=>{
    z.object({}).strict().parse(req.body)
    if(config.environment==='development'||!['test','live'].includes(config.stripeMode))throw problem('PROVIDER_DISABLED','Contrôle Stripe indisponible : simulation locale uniquement.',503)
    const {permission,bank}=await service.snapshot(req.userId)
    const approver=await payoutVerificationUser(pool,permission?.approved_by)
    if(!isAuthorizedPayoutBeneficiary({user:req.payoutUser,bank,permission,approver},config))throw problem('NOT_CONFIGURED','Autorisation bancaire explicite et rattachement Stripe valides requis.')
    try {const result=await stripeVerificationProvider(getStripe(),config).check(permission,bank);await pool.query('UPDATE payout_verification_permissions SET provider_verified_at=now() WHERE superhost_id=$1 AND environment=$2',[req.userId,config.environment]);res.json({bankName:result.bankName,status:result.status,accountName:result.accountName,checkedAt:new Date().toISOString()})}
    catch(error){throw problem(error.precheck?error.code:'PROVIDER_UNAVAILABLE',error.precheck?error.message:'Prestataire indisponible. Aucun virement exécuté.',503)}
  }))
  app.post('/api/admin/payout-verification/:testId/authorize-retry',auth,admin,route(guard),administrative('canAuthorizeRetry'),limited,wrap(async(req,res)=>{
    z.object({}).strict().parse(req.body)
    const test=(await pool.query('SELECT * FROM payout_verification_tests WHERE id=$1 AND environment=$2',[uuid.parse(req.params.testId),config.environment])).rows[0]
    if(!test)throw problem('NOT_FOUND','Demande introuvable.',404)
    res.json({test:await service.start(test.superhost_id,{retry:true,approvedBy:req.userId,authIssuedAt:req.authIssuedAt})})
  }))
  app.get('/api/admin/payout-verification/supervision',auth,admin,route(guard),administrative('canSupervise'),wrap(async(req,res)=>{
    const status=z.enum(['NOT_TESTED','PROCESSING','PENDING','SUCCEEDED','FAILED','RECONCILIATION_REQUIRED','REVERSED']).optional().parse(req.query.status)
    const result=await pool.query(`SELECT t.id,t.superhost_id,u.full_name,t.status,t.amount_cents,t.environment,t.provider_payout_id,t.succeeded_at,t.failure_message,t.reconciliation_status,t.bank_last4 FROM payout_verification_tests t JOIN users u ON u.id=t.superhost_id WHERE ($1::text IS NULL OR t.status=$1) ORDER BY t.requested_at DESC LIMIT 500`,[status||null]);res.json({tests:result.rows})
  }))
  app.put('/api/admin/payout-verification/permissions/:userId',auth,admin,route(guard),administrative('canApprove'),limited,wrap(async(req,res)=>{
    const target=uuid.parse(req.params.userId)
    const input=z.object({payoutMode:z.enum(['STRIPE_DIRECT','STRIPE_CONNECT']).default('STRIPE_CONNECT'),bankAccountId:uuid,providerAccountId:z.string().regex(/^acct_[A-Za-z0-9]+$/).optional(),providerBankId:z.string().regex(/^ba_[A-Za-z0-9]+$/),bankReviewReference:z.string().trim().max(160).optional(),bankReviewConfirmed:z.boolean().optional(),fundingAccount:z.string().trim().min(1).max(160),accountingPolicyReference:z.string().trim().min(1).max(160),enabled:z.boolean()}).strict().parse(req.body)
    const targetUser=await payoutVerificationUser(pool,target)
    if(!payoutVerificationAccess(targetUser,config).canViewOwn)throw problem('FORBIDDEN','Le bénéficiaire doit avoir un profil Superhôte actif et vérifié.',403)
    const bank=(await pool.query("SELECT b.* FROM account_payout_methods b WHERE b.id=$1 AND b.user_id=$2 AND b.status='active'",[input.bankAccountId,target])).rows[0]
    if(!bank)throw problem('BANK_MISSING','Compte bancaire bénéficiaire introuvable.')
    const adapter=stripeVerificationProvider(getStripe(),config)
    const permission={payout_mode:input.payoutMode,provider_account_id:input.providerAccountId,provider_bank_id:input.providerBankId,bank_review_reference:input.bankReviewReference}
    let verification
    if(input.payoutMode==='STRIPE_DIRECT') {
      if(!input.bankReviewConfirmed||!input.bankReviewReference)throw problem('BANK_REVIEW_REQUIRED','Confirmez la revue administrative du RIB et sa référence avant rattachement.')
      if(!Number.isFinite(req.authIssuedAt)||Date.now()/1000-req.authIssuedAt>300||req.authIssuedAt>Date.now()/1000+30)throw problem('RECENT_AUTH_REQUIRED','Reconnectez-vous avant de rattacher le compte principal.',401)
      let principal
      try {principal=await adapter.principalInfo()}catch{throw problem('PRINCIPAL_ACCOUNT_UNAVAILABLE','Le compte Stripe principal n’est pas accessible pour vérifier son identité.',503)}
      if(input.providerAccountId&&input.providerAccountId!==principal.id)throw problem('PRINCIPAL_ACCOUNT_MISMATCH','Le compte indiqué ne correspond pas au compte Stripe principal.')
      permission.provider_account_id=principal.id
    }else if(!input.providerAccountId)throw problem('ACCOUNT_REQUIRED','Un compte Stripe Connect bénéficiaire doit être indiqué.',400)
    try {verification=await adapter.check(permission,bank)}catch(error){throw problem(error.precheck?error.code:'PROVIDER_UNAVAILABLE',error.precheck?error.message:'Le rattachement ne peut pas être vérifié auprès de Stripe.',503)}
    const client=await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`INSERT INTO payout_verification_permissions (superhost_id,environment,bank_account_id,provider_account_id,provider_bank_id,funding_account,accounting_policy_reference,approved_by,enabled,payout_mode,bank_fingerprint,bank_review_reference,provider_verified_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now()) ON CONFLICT (superhost_id,environment) DO UPDATE SET bank_account_id=EXCLUDED.bank_account_id,provider_account_id=EXCLUDED.provider_account_id,provider_bank_id=EXCLUDED.provider_bank_id,funding_account=EXCLUDED.funding_account,accounting_policy_reference=EXCLUDED.accounting_policy_reference,approved_by=EXCLUDED.approved_by,enabled=EXCLUDED.enabled,payout_mode=EXCLUDED.payout_mode,bank_fingerprint=EXCLUDED.bank_fingerprint,bank_review_reference=EXCLUDED.bank_review_reference,provider_verified_at=now(),approved_at=now()`,[target,config.environment,bank.id,permission.provider_account_id,input.providerBankId,input.fundingAccount,input.accountingPolicyReference,req.userId,input.enabled,input.payoutMode,verification.bankFingerprint||null,input.bankReviewReference||null])
      await audit(client,null,req.userId,'permission_updated',{superhostId:target,environment:config.environment,enabled:input.enabled,payoutMode:input.payoutMode})
      await client.query('COMMIT')
    }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    res.json({configured:true})
  }))
  return service
}
