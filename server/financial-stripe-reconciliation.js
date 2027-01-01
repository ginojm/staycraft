import { integer, sum } from './financial-allocation.js'
export async function storeFinancialObservation(client,id,kind,reservationId,evidence){
 await client.query(`INSERT INTO financial_provider_observations(provider_id,kind,reservation_id,evidence) VALUES($1,$2,$3,$4) ON CONFLICT(provider_id) DO UPDATE SET evidence=EXCLUDED.evidence,observed_at=now() WHERE financial_provider_observations.kind=EXCLUDED.kind AND financial_provider_observations.reservation_id IS NOT DISTINCT FROM EXCLUDED.reservation_id`,[id,kind,reservationId,evidence])
}
const iso=timestamp=>{if(!Number.isSafeInteger(timestamp)||timestamp<=0)throw new Error('Date effective Stripe absente ou invalide.');return new Date(timestamp*1000).toISOString()}
function mode(object,environment){if(object.livemode!==(environment==='production'))throw new Error('Environnement Stripe incompatible.')}
export async function reconcileFinancialPayment(client,stripe,payment,environment){
 let charge
 if(payment.provider_payment_id?.startsWith('cs_')){
  const session=await stripe.checkout.sessions.retrieve(payment.provider_payment_id,{expand:['payment_intent.latest_charge.balance_transaction']})
  mode(session,environment)
  if(session.payment_status!=='paid')throw new Error('Session non payée.')
  const intent=typeof session.payment_intent==='string'?await stripe.paymentIntents.retrieve(session.payment_intent,{expand:['latest_charge.balance_transaction']}):session.payment_intent
  charge=intent?.latest_charge
 }else if(payment.provider_payment_id?.startsWith('pi_'))charge=(await stripe.paymentIntents.retrieve(payment.provider_payment_id,{expand:['latest_charge.balance_transaction']})).latest_charge
 else if(payment.provider_payment_id?.startsWith('ch_'))charge=payment.provider_payment_id
 if(typeof charge==='string')charge=await stripe.charges.retrieve(charge,{expand:['balance_transaction']})
 if(!charge)throw new Error('Charge Stripe introuvable.')
 mode(charge,environment)
 if(!charge.paid||!charge.captured||charge.currency!=='eur'||integer(charge.amount_captured)!==integer(payment.amount_cents))throw new Error('Montant, devise ou capture Stripe non concordants.')
 let balance=charge.balance_transaction
 if(typeof balance==='string')balance=await stripe.balanceTransactions.retrieve(balance)
 if(!balance||balance.currency!=='eur'||integer(balance.amount)!==integer(payment.amount_cents))throw new Error('Balance transaction non concordante.')
 const refunds=[];let cursor
 do{
  const page=await stripe.refunds.list({charge:charge.id,limit:100,...(cursor?{starting_after:cursor}:{})})
  refunds.push(...page.data);cursor=page.has_more?page.data.at(-1)?.id:null
  if(page.has_more&&!cursor)throw new Error('Liste des remboursements incomplète.')
  if(refunds.length>5000)throw new Error('Rapprochement trop volumineux : traitement administratif requis.')
 }while(cursor)
 const clientOwn=client.connect?await client.connect():client
 try{
  await clientOwn.query('BEGIN')
  await clientOwn.query('SELECT id FROM payment_transactions WHERE id=$1 FOR UPDATE',[payment.id])
  await storeFinancialObservation(clientOwn,payment.provider_payment_id,'charge',payment.reservation_id,{chargeId:charge.id,balanceTransaction:balance.id,feeCents:integer(balance.fee),netCents:integer(balance.net),availableOn:iso(balance.available_on),effectiveAt:iso(charge.created),disputed:charge.disputed===true,method:charge.payment_method_details?.type||'unknown',environment})
  let totalRefunded=0
  for(const refund of refunds){
   mode(refund,environment);if(refund.status!=='succeeded')continue
   if(refund.currency!=='eur'||(typeof refund.charge==='string'?refund.charge:refund.charge?.id)!==charge.id)throw new Error('Remboursement non concordant.')
   totalRefunded+=integer(refund.amount)
   let refundBalance=refund.balance_transaction
   if(typeof refundBalance==='string')refundBalance=await stripe.balanceTransactions.retrieve(refundBalance)
   if(refundBalance&&(refundBalance.currency!=='eur'||refundBalance.amount!==-refund.amount))throw new Error('Balance du remboursement non concordante.')
   await storeFinancialObservation(clientOwn,refund.id,'refund',payment.reservation_id,{effectiveAt:iso(refund.created),amountCents:refund.amount,feeCents:refundBalance?integer(refundBalance.fee):null,environment})
   if(refundBalance)await clientOwn.query(`INSERT INTO financial_transactions(reservation_id,kind,amount_cents,status,idempotency_key,metadata,occurred_at) VALUES($1,'stripe_fee',$2,'posted',$3,$4,$5) ON CONFLICT(idempotency_key) DO NOTHING`,[payment.reservation_id,-integer(refundBalance.fee),`stripe-fee:${refundBalance.id}`,{balanceTransaction:refundBalance.id},iso(refundBalance.created)])
   const old=(await clientOwn.query('SELECT payment_id,(amount*100)::bigint AS amount FROM payment_refunds WHERE provider_refund_id=$1',[refund.id])).rows[0]
   if(old&&(old.payment_id!==payment.id||Number(old.amount)!==refund.amount))throw new Error('Collision de remboursement.')
   await clientOwn.query("INSERT INTO payment_refunds(payment_id,amount,provider_refund_id,status) VALUES($1,$2::numeric/100,$3,'succeeded') ON CONFLICT(provider_refund_id) DO UPDATE SET status='succeeded'",[payment.id,refund.amount,refund.id])
  }
  if(totalRefunded!==integer(charge.amount_refunded))throw new Error('Remboursements Stripe incomplets.')
  await clientOwn.query(`UPDATE payment_transactions SET confirmed_at=$2,confirmation_source='stripe_charge',status=$3,updated_at=now() WHERE id=$1`,[payment.id,iso(charge.created),totalRefunded===Number(payment.amount_cents)?'refunded':totalRefunded?'partially_refunded':'paid'])
  await clientOwn.query(`INSERT INTO financial_transactions(reservation_id,kind,amount_cents,status,idempotency_key,metadata,occurred_at) VALUES($1,'stripe_fee',$2,'posted',$3,$4,$5) ON CONFLICT(idempotency_key) DO NOTHING`,[payment.reservation_id,-integer(balance.fee),`stripe-fee:${balance.id}`,{balanceTransaction:balance.id},iso(balance.created)])
  await clientOwn.query('COMMIT')
 }catch(error){await clientOwn.query('ROLLBACK');throw error}finally{if(client.connect)clientOwn.release()}
}
export async function reconcileFinancialStripe(client,stripe,{start,end,environment}){
 if(!stripe)throw Object.assign(new Error('Stripe non configuré. Aucune valeur fictive ne sera affichée.'),{status:409})
 const payments=(await client.query(`SELECT id,reservation_id,provider_payment_id,(amount*100)::bigint AS amount_cents FROM payment_transactions WHERE provider='stripe' AND status IN('paid','refunded','partially_refunded') AND (COALESCE(confirmed_at,created_at) AT TIME ZONE 'America/Martinique')::date BETWEEN $1 AND $2 ORDER BY created_at,id LIMIT 201`,[start,end])).rows
 if(payments.length>200)throw Object.assign(new Error('Plus de 200 paiements : rapprochez une période plus courte.'),{status:409})
 const failures=[];let reconciled=0
 for(const p of payments)try{await reconcileFinancialPayment(client,stripe,p,environment);reconciled++}catch(error){failures.push({paymentId:p.id,error:error.message.startsWith('Environnement')?error.message:'Rapprochement du paiement refusé ou incomplet. Vérifiez le compte, les droits et les montants dans Stripe.'})}
 const balance=await stripe.balance.retrieve();mode(balance,environment)
 await storeFinancialObservation(client,'platform-balance','balance',null,{availableCents:sum(balance.available.filter(b=>b.currency==='eur').map(b=>b.amount)),pendingCents:sum(balance.pending.filter(b=>b.currency==='eur').map(b=>b.amount)),environment})
 let cursor
 do{
  const page=await stripe.payouts.list({limit:100,created:{gte:Date.parse(start+'T00:00:00-04:00')/1000,lt:Date.parse(end+'T00:00:00-04:00')/1000+86400},...(cursor?{starting_after:cursor}:{})})
  for(const payout of page.data){mode(payout,environment);if(payout.currency!=='eur')continue
   const receipt=(await client.query("SELECT receipt_confirmed_at FROM payout_verification_tests WHERE provider_payout_id=$1 AND payout_mode='STRIPE_DIRECT' AND status='SUCCEEDED' AND reconciliation_status='matched'",[payout.id])).rows[0]
   await storeFinancialObservation(client,payout.id,'payout',null,{amountCents:payout.amount,status:payout.status,automatic:payout.automatic,effectiveAt:iso(payout.created),arrivalDate:iso(payout.arrival_date),receiptConfirmed:!!receipt?.receipt_confirmed_at,environment})
  }
  cursor=page.has_more?page.data.at(-1)?.id:null
  if(page.has_more&&!cursor)throw new Error('Liste de payouts incomplète.')
 }while(cursor)
 return {reconciled,failures,readOnlyProvider:true}
}
