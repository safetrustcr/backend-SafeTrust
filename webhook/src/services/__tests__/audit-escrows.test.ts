import { logger } from '../../middleware/logger'
import {
  AuditReport,
  isMissingAuditTableError,
  logInvalidEscrowDetails,
} from '../../scripts/audit-escrows'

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

describe('logInvalidEscrowDetails', () => {
  it('writes mismatch and unlinked details through the structured logger', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const report: AuditReport = {
      totalAudited: 3,
      valid: 1,
      mismatched: 1,
      unlinked: 1,
      details: [
        {
          contractId: 'C-valid',
          reservationId: 'R-valid',
          status: 'funded',
          valid: true,
          mismatches: [],
        },
        {
          contractId: 'C-mismatch',
          reservationId: 'R-mismatch',
          status: 'funded',
          valid: false,
          mismatches: ['amount mismatch'],
        },
        {
          contractId: 'C-unlinked',
          status: 'pending',
          valid: false,
          mismatches: ['Escrow is not linked to any booking reservation'],
        },
      ],
    }

    logInvalidEscrowDetails(report)

    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenNthCalledWith(1, 'audit.escrows.invalid', {
      contractId: 'C-mismatch',
      reservationId: 'R-mismatch',
      status: 'funded',
      mismatches: ['amount mismatch'],
    })
    expect(warn).toHaveBeenNthCalledWith(2, 'audit.escrows.invalid', {
      contractId: 'C-unlinked',
      reservationId: undefined,
      status: 'pending',
      mismatches: ['Escrow is not linked to any booking reservation'],
    })
  })
})
