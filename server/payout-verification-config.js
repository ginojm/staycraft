import { parseBoolean } from './config.js'
import { verificationAmountCents } from './payout-verification-amount.js'

export function payoutVerificationConfig(env=process.env) {
  const budget=Number(env.PAYOUT_TEST_BUDGET_CENTS || 0)
  const fee=Number(env.PAYOUT_TEST_MAX_FEE_CENTS || 0)
  if(!Number.isSafeInteger(budget)||budget<0||!Number.isSafeInteger(fee)||fee<0)throw new Error('Invalid payout verification budget')
  return {
    environment:env.APP_ENV||'development', stripeMode:env.STRIPE_MODE||'disabled',
    enabled:parseBoolean(env.ENABLE_PAYOUT_TEST,false),
    paymentsEnabled:parseBoolean(env.ENABLE_STRIPE_PAYMENTS,false),
    ownFundsApproved:parseBoolean(env.PAYOUT_TEST_OWN_FUNDS_APPROVED,false),
    budgetCents:budget,maxFeeCents:fee,
    approvers:(env.PAYOUT_TEST_APPROVER_IDS||'').split(',').map(value=>value.trim()).filter(Boolean),
    fundingAccount:env.PAYOUT_TEST_FUNDING_ACCOUNT?.trim()||'',
    accountingPolicyReference:env.PAYOUT_TEST_ACCOUNTING_POLICY_REFERENCE?.trim()||'',
  }
}
export function verificationExecutionAllowed(config) {
  // Dedicated own-funds verification permission, NOT ordinary owner payouts.
  // ENABLE_PAYOUTS remains enforced independently by config.js / payouts.js.
  return config.enabled&&config.paymentsEnabled&&config.ownFundsApproved&&config.approvers?.length>0&&config.budgetCents>=verificationAmountCents+config.maxFeeCents&&
    ((config.environment==='production'&&config.stripeMode==='live')||(config.environment==='staging'&&config.stripeMode==='test'))
}
