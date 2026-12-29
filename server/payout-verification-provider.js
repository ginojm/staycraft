const fail=(code,message)=>{throw Object.assign(new Error(message),{code,status:409,precheck:true})}
export function stripeVerificationProvider(stripe,config) {
  if(!stripe)fail('PROVIDER_UNAVAILABLE','Prestataire indisponible.')
  return {
    async check(permission,bank) {
      const account=await stripe.accounts.retrieve(permission.provider_account_id)
      if(account.deleted||!account.payouts_enabled||account.requirements?.disabled_reason||account.capabilities?.transfers!=='active')fail('ACCOUNT_NOT_READY','Le compte Stripe bénéficiaire n’est pas éligible aux virements.')
      const external=await stripe.accounts.retrieveExternalAccount(permission.provider_account_id,permission.provider_bank_id)
      if(external.object!=='bank_account'||external.status!=='verified'||external.currency!=='eur'||external.last4!==bank.iban_last4||external.country!==bank.bank_country)fail('BANK_NOT_VERIFIED','Le compte bancaire Stripe doit être vérifié et correspondre au compte configuré.')
      const platform=await stripe.balance.retrieve()
      if(platform.livemode!==(config.environment==='production'))fail('ENVIRONMENT_MISMATCH','Environnement Stripe incompatible.')
      const available=platform.available.filter(item=>item.currency==='eur').reduce((sum,item)=>sum+item.amount,0)
      if(available<50+config.maxFeeCents)fail('INSUFFICIENT_FUNDS','Solde EUR disponible insuffisant pour le montant et la réserve de frais autorisée.')
      // Manual payouts are required: automatic payouts could sweep the transferred funds.
      const settings=await stripe.balanceSettings.retrieve({}, {stripeAccount:permission.provider_account_id})
      if(settings.payments?.payouts?.schedule?.interval!=='manual')fail('MANUAL_PAYOUT_REQUIRED','Le compte bénéficiaire doit être configuré pour des versements manuels.')
      return {bankName:external.bank_name||null,status:external.status}
    },
    transfer(test) { return stripe.transfers.create({amount:50,currency:'eur',destination:test.provider_account_id,transfer_group:`payout-verification-${test.id}`,metadata:{payoutVerificationId:test.id},description:'GINOT-IMMO SAS — vérification bancaire'},{idempotencyKey:`${test.idempotency_key}:transfer`,maxNetworkRetries:0}) },
    payout(test) { return stripe.payouts.create({amount:50,currency:'eur',destination:test.provider_bank_id,method:'standard',statement_descriptor:'FOYALSTAYS.FR',metadata:{payoutVerificationId:test.id},description:'Vérification bancaire GINOT-IMMO SAS'},{stripeAccount:test.provider_account_id,idempotencyKey:`${test.idempotency_key}:payout`,maxNetworkRetries:0}) },
    retrieve(test) {return stripe.payouts.retrieve(test.provider_payout_id,{expand:['balance_transaction']},{stripeAccount:test.provider_account_id})},
    async find(test) {
      const result=[]
      for await(const payout of stripe.payouts.list({limit:100},{stripeAccount:test.provider_account_id})) {
        if(payout.metadata?.payoutVerificationId===test.id)result.push(payout)
      }
      if(result.length!==1)return null
      return result[0]
    },
  }
}
