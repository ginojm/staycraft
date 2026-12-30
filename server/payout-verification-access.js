import { isSuperhostUser } from './config.js'

// Superhôte is the functional profile for persisted technical role admin only.
// Neither legacy role names, email addresses nor JWT claims grant this profile.
export function payoutVerificationAccess(user,config) {
  const canViewOwn=isSuperhostUser(user)
  const designated=canViewOwn&&config.approvers.includes(user.id)
  return {
    canViewOwn,
    canSupervise:designated,
    canApprove:designated,
    canAuthorizeRetry:designated,
  }
}

export async function payoutVerificationUser(db,id) {
  if(!id)return null
  return (await db.query('SELECT id,role,is_active,email_verified_at FROM users WHERE id=$1',[id])).rows[0]||null
}

// An administrative role is never a financial-beneficiary authorization.
export function isAuthorizedPayoutBeneficiary({user,bank,permission,approver},config) {
  return Boolean(payoutVerificationAccess(user,config).canViewOwn&&bank?.user_id===user.id&&
    permission?.superhost_id===user.id&&permission.environment===config.environment&&permission.enabled&&
    permission.bank_account_id===bank.id&&permission.provider_account_id&&permission.provider_bank_id&&
    (permission.payout_mode!=='STRIPE_DIRECT'||permission.bank_fingerprint&&permission.bank_review_reference&&permission.provider_verified_at)&&
    permission.approved_by===approver?.id&&payoutVerificationAccess(approver,config).canApprove)
}
