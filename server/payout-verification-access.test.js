import { test } from 'node:test'
import assert from 'node:assert/strict'
import { payoutVerificationAccess,isAuthorizedPayoutBeneficiary } from './payout-verification-access.js'

const config={environment:'staging',approvers:['reviewer']}
const account=(role,id='beneficiary')=>({id,role,is_active:true,email_verified_at:'2026-01-01'})

test('payout personal access follows active verified admin/superhost hierarchy without implicit approval',()=>{
  for(const role of ['admin','superhost']) {
    const rights=payoutVerificationAccess(account(role),config)
    assert.equal(rights.canViewOwn,true)
    assert.equal(rights.canApprove,false)
    assert.equal(rights.canAuthorizeRetry,false)
  }
  for(const user of [null,account('host'),account('user'),{...account('admin'),is_active:false},{...account('superhost'),email_verified_at:null},{...account('admin'),email_verified_at:null}])assert.equal(payoutVerificationAccess(user,config).canViewOwn,false)
})

test('payout administrative rights require an explicitly designated privileged responsible',()=>{
  assert.equal(payoutVerificationAccess(account('admin'),config).canSupervise,false)
  assert.equal(payoutVerificationAccess(account('superhost'),config).canSupervise,false)
  for(const role of ['admin','superhost']) {
    const rights=payoutVerificationAccess(account(role,'reviewer'),config)
    assert.equal(rights.canSupervise,true);assert.equal(rights.canApprove,true);assert.equal(rights.canAuthorizeRetry,true)
  }
  assert.equal(payoutVerificationAccess(account('user','reviewer'),config).canApprove,false)
})

test('admin financial eligibility still requires its own approved bank, environment and current approver',()=>{
  const user=account('admin'),bank={id:'bank',user_id:user.id},approver=account('admin','reviewer')
  const permission={superhost_id:user.id,environment:'staging',enabled:true,bank_account_id:bank.id,provider_account_id:'acct_test',provider_bank_id:'ba_test',approved_by:approver.id}
  const complete={user,bank,permission,approver}
  assert.equal(isAuthorizedPayoutBeneficiary(complete,config),true)
  for(const patch of [{permission:null},{bank:{...bank,user_id:'other'}},{permission:{...permission,enabled:false}},{permission:{...permission,environment:'production'}},{permission:{...permission,superhost_id:'other'}},{permission:{...permission,provider_bank_id:null}},{approver:{...approver,is_active:false}},{approver:account('superhost','unlisted')}])assert.equal(isAuthorizedPayoutBeneficiary({...complete,...patch},config),false)
})
