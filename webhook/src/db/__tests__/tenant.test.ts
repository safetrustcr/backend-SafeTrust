import { requireTenant, TenantMismatchError } from '../tenant'

describe('db/tenant', () => {
  it('returns a verified tenant unchanged', () => {
    expect(requireTenant('safetrust')).toBe('safetrust')
  })

  it.each([undefined, null, '', '   ', 42])('rejects %p before any query runs', (value) => {
    expect(() => requireTenant(value)).toThrow(TenantMismatchError)
  })

  it('maps to a 403 with the tenant_mismatch code', () => {
    const error = new TenantMismatchError()
    expect(error.statusCode).toBe(403)
    expect(error.code).toBe('tenant_mismatch')
  })
})
