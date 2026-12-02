import { isMissingAuditTableError } from '../../scripts/audit-escrows'

describe('isMissingAuditTableError', () => {
  it('recognizes PostgreSQL undefined-table errors only', () => {
    expect(isMissingAuditTableError(Object.assign(new Error('missing'), { code: '42P01' }))).toBe(
      true,
    )
    expect(isMissingAuditTableError(Object.assign(new Error('denied'), { code: '42501' }))).toBe(
      false,
    )
    expect(isMissingAuditTableError(new Error('unexpected'))).toBe(false)
  })
})
