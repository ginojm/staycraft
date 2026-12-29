import { parseBoolean } from './config.js'

export function payoutVerificationConfig(env=process.env) {
  const budget=Number(env.PAYOUT_TEST_BUDGET_CENTS || 0)
  const fee=Number(env.PAYOUT_TEST_MAX_FEE_CENTS || 0)
  if(!Number.isSafeInteger(budget)||budget<0||!Number.isSafeInteger(fee)||fee<0)throw new Error('Invalid payout verification budget')
  return {
    environment:env.APP_ENV||'development', stripeMode:env.STRIPE_MODE||'disabled',
    enabled:parseBoolean(env.ENABLE_PAYOUT_TEST,false), payoutsEnabled:parseBoolean(env.ENABLE_PAYOUTS,false),
    paymentsEnabled:parseBoolean(env.ENABLE_STRIPE_PAYMENTS,false),
    ownFundsApproved:parseBoolean(env.PAYOUT_TEST_OWN_FUNDS_APPROVED,false),
    budgetCents:budget,maxFeeCents:fee,
    approvers:(env.PAYOUT_TEST_APPROVER_IDS||'').split(',').map(value=>value.trim()).filter(Boolean),
  }
}
export function verificationExecutionAllowed(config) {
  return config.enabled&&config.payoutsEnabled&&config.paymentsEnabled&&config.ownFundsApproved&&config.budgetCents>=50+config.maxFeeCents&&
    ((config.environment==='production'&&config.stripeMode==='live')||(config.environment==='staging'&&config.stripeMode==='test'))
}
