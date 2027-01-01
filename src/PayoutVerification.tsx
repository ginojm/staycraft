import {useEffect,useRef,useState} from 'react'
import {Banknote,CheckCircle2,Clock3,LockKeyhole,RefreshCw,ShieldCheck,ExternalLink} from 'lucide-react'
import {apiRequest} from './api'
import ErrorSnackbar from './ErrorSnackbar'
import {confirmAction} from './ConfirmDialog'

type Test={id:string;status:string;provider:string;amount_cents:number;bank_last4:string;provider_payout_id:string|null;requested_at:string;succeeded_at:string|null;success_locked_at:string|null;receipt_confirmed_at:string|null;receipt_received_on:string|null;reconciliation_status:string;failure_message:string|null}
type Data={bank:{holder_name:string;bank_name:string|null;iban_last4:string;bic_last4:string;bank_country:string}|null;providerAccount:{mode:string;authorized:boolean}|null;test:Test|null;bankVerified:boolean;bankChanged:boolean;companyLocked:boolean;canApprove:boolean;canConfirmReceipt:boolean;canExecute:boolean;canSimulate:boolean;environment:string;amountCents:number;feeCeilingCents:number;eligibility:string;eligibilityReasons:string[];dashboardUrl:string}
const money=(value:number)=>(value/100).toFixed(2).replace('.',',')+' €'
const date=(value:string|null)=>value?new Date(value).toLocaleString('fr-FR'):'—'
function status(data:Data){
  if(data.bankChanged)return 'Vérification manuelle requise — le compte bancaire a changé'
  if(data.bankVerified)return 'Compte bancaire vérifié'
  if(data.test?.status==='REVERSED')return 'Vérification manuelle requise — retour bancaire après paiement'
  if(data.test?.status==='SUCCEEDED')return 'En attente de confirmation de réception bancaire'
  if(data.test?.status==='FAILED')return 'Virement échoué — contrôle administratif requis'
  if(data.test?.status==='RECONCILIATION_REQUIRED')return 'Vérification manuelle requise'
  if(data.test?.status==='PROCESSING')return 'Virement demandé'
  if(data.test?.status==='PENDING')return 'Virement en cours'
  if(data.companyLocked)return 'Test définitivement verrouillé pour GINOT-IMMO SAS'
  return data.canExecute?'Prêt pour vérification':data.bank?'Configuration requise':'Non vérifié'
}
export default function PayoutVerification({token}:{token:string}){
  const [data,setData]=useState<Data|null>(null)
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
  const [receivedOn,setReceivedOn]=useState(new Date().toISOString().slice(0,10))
  const sequence=useRef(0)
  const load=async()=>{const current=++sequence.current;const result=await apiRequest<Data>('/admin/payout-verification',token);if(current===sequence.current)setData(result)}
  useEffect(()=>{setData(null);void load().catch(reason=>setError(reason.message));return()=>{sequence.current++}},[token])
  useEffect(()=>{
    if(busy||!data?.test||!['PROCESSING','PENDING','SUCCEEDED'].includes(data.test.status))return
    const timer=window.setInterval(()=>{if(!document.hidden)void load().catch(reason=>setError(reason.message))},15000)
    return()=>window.clearInterval(timer)
  },[token,data?.test?.status,busy])
  const run=async(action:()=>Promise<unknown>)=>{if(busy)return;setBusy(true);setError('');setNotice('');try{await action();await load()}catch(reason){setError(reason instanceof Error?reason.message:'Opération impossible.')}finally{setBusy(false)}}
  const setup=()=>run(async()=>{
    const result=await apiRequest<{choices:{label:string;selection:string}[];missing:string[]}>('/admin/payout-verification/setup',token)
    if(result.missing.length){setNotice(result.missing.join(' '));return}
    const choice=result.choices[0]
    if(!choice)throw new Error('Vérification manuelle de la banque requise dans Stripe.')
    if(await confirmAction('Compte proposé : '+choice.label+'.\n\nConfirmez-vous avoir comparé ce compte au RIB professionnel dans Stripe ? Cette action rattache la banque mais n’effectue aucun virement.',{title:'Confirmer le compte professionnel',confirmLabel:'Confirmer le compte'}))await apiRequest('/admin/payout-verification/link-principal',token,{method:'POST',body:JSON.stringify({selection:choice.selection,reviewConfirmed:true})})
  })
  const execute=async(simulation=false)=>{
    if(!data||busy)return
    const environmentLabel=simulation?'SIMULATION — aucun argent réel.\n\n':data.environment==='production'?'VIREMENT RÉEL EN PRODUCTION.\n\n':'MODE TEST STRIPE — aucun fonds réel.\n\n'
    if(await confirmAction(environmentLabel+'Un virement unique de '+money(data.amountCents)+' sera envoyé vers le compte bancaire professionnel de GINOT-IMMO SAS se terminant par '+(data.bank?.iban_last4||'—')+'.\n\nRéserve maximale de frais autorisée : '+money(data.feeCeilingCents)+' selon la politique financière approuvée. Le montant autorisé ne sera jamais augmenté automatiquement.\nLibellé demandé : FOYALSTAYS.FR (affichage final selon la banque).\n\nConfirmez-vous cette opération ?',{title:'Vérification bancaire',confirmLabel:simulation?'Confirmer la simulation':'Confirmer le virement'}))await run(()=>apiRequest(simulation?'/admin/payout-verification/simulate':'/admin/payout-verification',token,{method:'POST',body:JSON.stringify(simulation?{outcome:'success'}:{confirmedAmountCents:data.amountCents,confirmedFeeCents:data.feeCeilingCents})}))
  }
  const receipt=async()=>{
    if(!data?.test||busy)return
    if(await confirmAction('Confirmez-vous avoir constaté sur le relevé bancaire professionnel la réception de '+money(data.test.amount_cents)+' le '+receivedOn+', pour le virement '+(data.test.provider_payout_id||'—')+' ?\n\nCette déclaration sera enregistrée et le payout sera rapproché auprès de Stripe.',{title:'Confirmer la réception bancaire',confirmLabel:'Réception constatée'}))await run(()=>apiRequest('/admin/payout-verification/confirm-receipt',token,{method:'POST',body:JSON.stringify({received:true,receivedOn})}))
  }
  const progress=data?.bankVerified?4:data?.test?.status==='SUCCEEDED'?3:data?.test?2:data?.providerAccount?.authorized?1:0
  return <section className="pricing-engine-panel billing-settings-panel payout-verification-simple">
    <header className="settings-heading"><div><p className="settings-kicker">FOYALSTAYS · COMPTE PROFESSIONNEL</p><h1>Configuration des virements</h1><p>Vérifiez une seule fois la réception d’un virement sur la banque de GINOT-IMMO SAS.</p></div><button className="settings-refresh" disabled={busy} onClick={()=>void run(load)}><RefreshCw size={17}/>Actualiser</button></header>
    {error&&<ErrorSnackbar>{error}</ErrorSnackbar>}{notice&&<p role="status" className="pricing-notice">{notice}</p>}
    {!data?<p>Chargement…</p>:<>
      <article className="pricing-card">
        <div className="pricing-card-title"><h2><Banknote size={22}/>Compte bancaire bénéficiaire</h2><span className={'tax-rule-status '+(data.bankVerified?'tax-rule-status--validated':'')}>{data.bankVerified?<CheckCircle2 size={17}/>:<ShieldCheck size={17}/>} {status(data)}</span></div>
        <dl className="payout-verification-details">
          <div><dt>Titulaire</dt><dd>{data.bank?.holder_name||'GINOT-IMMO SAS — à configurer'}</dd></div><div><dt>IBAN</dt><dd>{data.bank?'•••• '+data.bank.iban_last4:'À renseigner dans votre compte'}</dd></div><div><dt>BIC</dt><dd>{data.bank?.bic_last4?'•••• '+data.bank.bic_last4:'Non communiqué'}</dd></div><div><dt>Pays / devise</dt><dd>{data.bank?.bank_country||'—'} / EUR</dd></div><div><dt>Banque</dt><dd>{data.bank?.bank_name||'Non communiquée'}</dd></div><div><dt>Prestataire</dt><dd>Stripe · compte principal</dd></div><div><dt>Statut</dt><dd>{status(data)}</dd></div>
        </dl>
        {!data.test&&!data.companyLocked&&<div className="pricing-toolbar">{data.canApprove&&<button type="button" className="tax-rule-action" disabled={busy} onClick={()=>void setup()}>Compléter la configuration bancaire</button>}<a className="tax-rule-action" href={data.dashboardUrl} target="_blank" rel="noreferrer"><ExternalLink size={16}/>Ouvrir Stripe</a></div>}
        {!data.bankVerified&&<ul className="pricing-muted">{data.eligibilityReasons.map(reason=><li key={reason}>{reason}</li>)}</ul>}
        {data.bankChanged&&<p className="pricing-warning">La vérification historique concernait la banque finissant par {data.test?.bank_last4}. Aucun nouveau test ne peut être demandé pour le nouveau compte.</p>}
      </article>
      <article className="pricing-card">
        <h2>{data.bankVerified?'Votre compte bancaire est vérifié.':'Vérification du compte professionnel'}</h2>
        <ol className="bank-verification-progress">{['Configuration autorisée','Virement demandé','Payé par Stripe','Réception bancaire confirmée'].map((step,index)=><li key={step} className={index<progress?'complete':''}>{index<progress?<CheckCircle2 size={17}/>:<Clock3 size={17}/>} {step}</li>)}</ol>
        {data.environment!=='production'&&<p className="pricing-warning">Environnement {data.environment} : aucun fonds réel. Une simulation ne consomme pas le droit de production.</p>}
        {data.test?.provider==='simulation'&&<p><strong>Simulation uniquement.</strong></p>}
        {data.test?<><dl className="payout-verification-details">
          <div><dt>Montant de l’opération</dt><dd>{money(data.test.amount_cents)}</dd></div><div><dt>Date d’exécution / annonce Stripe</dt><dd>{date(data.test.succeeded_at||data.test.requested_at)}</dd></div><div><dt>Date de réception sur le relevé</dt><dd>{data.test.receipt_received_on?String(data.test.receipt_received_on).slice(0,10).split('-').reverse().join('/'):'—'}</dd></div><div><dt>Confirmation enregistrée</dt><dd>{date(data.test.receipt_confirmed_at)}</dd></div><div><dt>Référence Stripe</dt><dd>{data.test.provider_payout_id||'En attente'}</dd></div>
        </dl><p role="status">{status(data)}</p>{data.test.failure_message&&<p>{data.test.failure_message}</p>}
        {data.test.success_locked_at&&<p><LockKeyhole size={17}/> Test définitivement verrouillé{data.environment==='production'?' pour GINOT-IMMO SAS':''}.</p>}
        {data.test.provider==='stripe'&&<button className="tax-rule-action" disabled={busy} onClick={()=>void run(()=>apiRequest('/admin/payout-verification/reconcile',token,{method:'POST',body:'{}'}))}>Rapprocher avec Stripe</button>}
        {data.test.status==='SUCCEEDED'&&!data.bankVerified&&!data.bankChanged&&data.canConfirmReceipt&&<div className="pricing-fields"><label>Date de réception sur le relevé<input name="bank-receipt-date" type="date" max={new Date().toISOString().slice(0,10)} value={receivedOn} onChange={event=>setReceivedOn(event.target.value)}/></label><button className="button-dark" disabled={busy||!receivedOn||data.test.reconciliation_status!=='matched'} onClick={()=>void receipt()}>Confirmer la réception bancaire</button>{data.test.reconciliation_status!=='matched'&&<p>Le rapprochement de la référence et des frais Stripe doit être terminé avant confirmation.</p>}</div>}
        </>:<><p>Virement unique : <strong>{money(data.amountCents)}</strong>. Réserve de frais autorisée : {money(data.feeCeilingCents)}.</p><button className="button-dark" disabled={busy||!data.canExecute||data.companyLocked} onClick={()=>void execute()}>{data.companyLocked?<LockKeyhole size={17}/>:<Banknote size={17}/>}Effectuer le virement de vérification</button>{data.canSimulate&&<button className="text-button" disabled={busy||!data.bank} onClick={()=>void execute(true)}>Simuler sans argent réel</button>}</>}
        <p className="pricing-muted">Le statut payé de Stripe n’est pas une preuve définitive de réception. Un échec bancaire tardif impose une vérification manuelle, sans nouvel envoi automatique.</p>
      </article>
    </>}
  </section>
}
