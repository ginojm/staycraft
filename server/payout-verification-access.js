import { isPrivilegedUser } from './config.js'

// Reuse StayCraft's persisted admin/superhost policy. JWT claims never grant roles.
export function payoutVerificationAccess(user,config) {
  const canViewOwn=isPrivilegedUser(user)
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
    permission.approved_by===approver?.id&&payoutVerificationAccess(approver,config).canApprove)
}
