const fail=(code,message)=>{throw Object.assign(new Error(message),{code,status:409,precheck:true})}
import { verificationAmountCents } from './payout-verification-amount.js'
export const isDirectPayout=row=>row?.payout_mode==='STRIPE_DIRECT'
const identity=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]/g,'')
export function stripeVerificationProvider(stripe,config) {
  if(!stripe)fail('PROVIDER_UNAVAILABLE','Prestataire indisponible.')
  const principal=async(expected)=>{
    const account=await stripe.accounts.retrieve(null)
    if(!account?.id||account.deleted||expected&&account.id!==expected)fail('PRINCIPAL_ACCOUNT_MISMATCH','Le compte Stripe principal ne correspond pas au rattachement approuvé.')
    return account
  }
  const requestOptions=test=>isDirectPayout(test)?{}:{stripeAccount:test.provider_account_id}
  const assertScope=async test=>{if(isDirectPayout(test))await principal(test.provider_account_id)}
  return {
    async principalInfo() {
      const account=await principal()
      return {id:account.id,name:account.company?.name||account.business_profile?.name||null,payoutsEnabled:!!account.payouts_enabled,
        banks:(account.external_accounts?.data||[]).filter(bank=>bank.object==='bank_account').map(bank=>({id:bank.id,last4:bank.last4,country:bank.country,currency:bank.currency,holder:bank.account_holder_name||null,status:bank.status})),
        visibilityLimited:!account.external_accounts||!!account.external_accounts.has_more}
    },
    async check(permission,bank) {
      const direct=isDirectPayout(permission)
      const account=direct?await principal(permission.provider_account_id):await stripe.accounts.retrieve(permission.provider_account_id)
      if(account.deleted||!account.payouts_enabled||account.requirements?.disabled_reason||(!direct&&account.capabilities?.transfers!=='active'))fail('ACCOUNT_NOT_READY','Le compte Stripe bénéficiaire n’est pas éligible aux virements.')
      let external=direct?(account.external_accounts?.data||[]).find(item=>item.id===permission.provider_bank_id):null
      if(!external) {
        try {external=await stripe.accounts.retrieveExternalAccount(permission.provider_account_id,permission.provider_bank_id)}
        catch(error){if(direct)fail('BANK_VISIBILITY_INSUFFICIENT','Stripe ne permet pas de lire cette destination du compte principal. Faites confirmer son accès et sa vérification dans le Dashboard ou auprès de Stripe ; aucun virement ne sera effectué.');throw error}
      }
      if(external.object!=='bank_account'||external.status!=='verified'||external.currency!=='eur'||external.last4!==bank.iban_last4||external.country!==bank.bank_country)fail('BANK_NOT_VERIFIED','Le compte bancaire Stripe doit être vérifié et correspondre au compte configuré.')
      if(direct) {
        // A trading/brand name is not the legal holder name.
        const accountName=account.company?.name
        const holder=external.account_holder_name||accountName
        if(!external.fingerprint||!holder||identity(holder)!==identity(bank.holder_name)||accountName&&identity(accountName)!==identity(bank.holder_name))fail('BANK_IDENTITY_INSUFFICIENT','L’identité bancaire ne peut pas être suffisamment rapprochée du titulaire configuré. Les derniers chiffres de l’IBAN ne suffisent pas.')
        if(permission.bank_fingerprint&&permission.bank_fingerprint!==external.fingerprint)fail('BANK_FINGERPRINT_MISMATCH','La référence bancaire Stripe a changé : nouvelle revue administrative requise.')
        if(!permission.bank_review_reference)fail('BANK_REVIEW_REQUIRED','Une référence de revue administrative du RIB est obligatoire.')
      }
      const platform=await stripe.balance.retrieve()
      if(platform.livemode!==(config.environment==='production'))fail('ENVIRONMENT_MISMATCH','Environnement Stripe incompatible.')
      const available=platform.available.filter(item=>item.currency==='eur').reduce((sum,item)=>sum+item.amount,0)
      if(available<(permission.amount_cents??verificationAmountCents)+config.maxFeeCents)fail('INSUFFICIENT_FUNDS','Solde EUR disponible insuffisant pour le montant et la réserve de frais autorisée.')
      // Manual payouts are required: automatic payouts could sweep the transferred funds.
      if(!direct) {
        const settings=await stripe.balanceSettings.retrieve({}, {stripeAccount:permission.provider_account_id})
        if(settings.payments?.payouts?.schedule?.interval!=='manual')fail('MANUAL_PAYOUT_REQUIRED','Le compte bénéficiaire doit être configuré pour des versements manuels.')
      }
      return {bankName:external.bank_name||null,status:external.status,bankFingerprint:external.fingerprint||null,accountName:account.company?.name||account.business_profile?.name||null}
    },
    transfer(test) { if(isDirectPayout(test))fail('DIRECT_TRANSFER_FORBIDDEN','Aucun Transfer ne doit précéder un versement direct.');return stripe.transfers.create({amount:test.amount_cents??verificationAmountCents,currency:'eur',destination:test.provider_account_id,transfer_group:`payout-verification-${test.id}`,metadata:{payoutVerificationId:test.id},description:'GINOT-IMMO SAS — vérification bancaire'},{idempotencyKey:`${test.idempotency_key}:transfer`,maxNetworkRetries:0}) },
    payout(test) { if(!test.provider_bank_id)fail('DESTINATION_REQUIRED','Aucune destination bancaire explicite n’est rattachée.');return stripe.payouts.create({amount:test.amount_cents??verificationAmountCents,currency:'eur',destination:test.provider_bank_id,method:'standard',statement_descriptor:'FOYALSTAYS.FR',metadata:{payoutVerificationId:test.id},description:'Vérification bancaire GINOT-IMMO SAS'},{...requestOptions(test),idempotencyKey:`${test.idempotency_key}:payout`,maxNetworkRetries:0}) },
    async retrieve(test) {await assertScope(test);return stripe.payouts.retrieve(test.provider_payout_id,{expand:['balance_transaction']},requestOptions(test))},
    async find(test) {
      const result=[]
      await assertScope(test)
      for await(const payout of stripe.payouts.list({limit:100},requestOptions(test))) {
        if(payout.metadata?.payoutVerificationId===test.id)result.push(payout)
      }
      if(result.length!==1)return null
      return result[0]
    },
  }
}
