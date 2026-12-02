import { ForbiddenError } from '../utils/errors'

// ── Tenant scoping for SQL writes ──────────────────────────────────────────────
//
// Every repository function that reads or writes tenant data takes the tenant
// as a parameter: the session tenant (`req.context.tenantId`) for user requests,
// or the platform tenant (`getPlatformTenantId()`) for jobs and server-to-server
// calls. It goes into the SQL itself (`WHERE tenant_id = $n` or the inserted
// `tenant_id`), so a query can never touch another tenant's rows.
//
// This replaces the variable check of the former admin Hasura client
// (`assertTenantScopedVariables`): with one tenant parameter there is no
// second tenant value that could disagree with it.

export class TenantMismatchError extends ForbiddenError {
  constructor(message = 'Tenant does not match the verified session tenant') {
    super(message, { code: 'tenant_mismatch' })
    this.name = 'TenantMismatchError'
  }
}

/**
 * Return `tenantId` when it is a non-empty string. Throws `TenantMismatchError`
 * before any query runs when a caller has no verified tenant.
 */
export function requireTenant(tenantId: unknown): string {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    throw new TenantMismatchError('A verified tenant is required for this write')
  }
  return tenantId
}
