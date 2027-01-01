import {test} from 'node:test'
import assert from 'node:assert/strict'
import {payoutVerificationConfig,verificationExecutionAllowed} from './payout-verification-config.js'

const approved={APP_ENV:'production',STRIPE_MODE:'live',ENABLE_STRIPE_PAYMENTS:'true',ENABLE_PAYOUTS:'false',ENABLE_PAYOUT_TEST:'true',PAYOUT_TEST_OWN_FUNDS_APPROVED:'true',PAYOUT_TEST_BUDGET_CENTS:'200',PAYOUT_TEST_MAX_FEE_CENTS:'5',PAYOUT_TEST_APPROVER_IDS:'00000000-0000-4000-8000-000000000001'}
test('verification policy is independent of ordinary payouts and remains opt-in',()=>{
  assert.equal(verificationExecutionAllowed(payoutVerificationConfig(approved)),true)
  assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,ENABLE_PAYOUTS:'true'})),true)
  assert.equal(verificationExecutionAllowed(payoutVerificationConfig({})),false)
  for(const name of ['ENABLE_PAYOUT_TEST','ENABLE_STRIPE_PAYMENTS','PAYOUT_TEST_OWN_FUNDS_APPROVED'])assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,[name]:'false'})),false)
  assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,PAYOUT_TEST_APPROVER_IDS:''})),false)
})
test('verification budget covers fixed amount and approved fee ceiling without raising the amount',()=>{
  for(const budget of ['0','99','104'])assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,PAYOUT_TEST_BUDGET_CENTS:budget})),false)
  assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,PAYOUT_TEST_BUDGET_CENTS:'105'})),true)
  for(const value of ['-1','1.5','NaN','9007199254740992'])assert.throws(()=>payoutVerificationConfig({...approved,PAYOUT_TEST_MAX_FEE_CENTS:value}))
})
test('verification mode separation remains strict',()=>{
  for(const [environment,mode] of [['development','test'],['development','live'],['staging','live'],['production','test'],['production','disabled']])assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,APP_ENV:environment,STRIPE_MODE:mode})),false)
  assert.equal(verificationExecutionAllowed(payoutVerificationConfig({...approved,APP_ENV:'staging',STRIPE_MODE:'test'})),true)
})
