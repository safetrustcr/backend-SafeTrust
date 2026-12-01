import { readFileSync } from 'fs'
import { join } from 'path'

const dir = join(__dirname, '../../../migrations/safetrust/1793400000000_normalize_duplicated_facts')
const up = readFileSync(join(dir, 'up.sql'), 'utf8')
const down = readFileSync(join(dir, 'down.sql'), 'utf8')

describe('issue #790 normalization migration', () => {
  it('backfills user_roles before dropping users.role', () => {
    const backfill = up.indexOf('INSERT INTO safetrust.user_roles')
    const drop = up.indexOf('DROP COLUMN role')
    expect(backfill).toBeGreaterThanOrEqual(0)
    expect(drop).toBeGreaterThanOrEqual(0)
    expect(backfill).toBeLessThan(drop)
  })
  it('merges capacity into max_guests without lowering it, then drops capacity', () => {
    expect(up).toContain('GREATEST(')
    expect(up).toContain('DROP COLUMN capacity')
  })
  it('moves user_id_list into a join table and drops the array', () => {
    expect(up).toContain('CREATE TABLE safetrust.pricing_override_users')
    expect(up).toContain('DROP COLUMN user_id_list')
  })
  it('renames tenant_id to bidder_id and rewrites triggers', () => {
    expect(up).toContain('RENAME COLUMN tenant_id TO bidder_id')
    expect(up).not.toMatch(/WHERE tenant_id/)
  })
  it('has a down migration restoring every dropped column', () => {
    for (const c of ['ADD COLUMN role', 'ADD COLUMN capacity', 'ADD COLUMN user_id_list', 'RENAME COLUMN bidder_id TO tenant_id']) {
      expect(down).toContain(c)
    }
  })
})

describe('confirmation retry tenant uniqueness migration', () => {
  const retryDir = join(__dirname, '../../../migrations/safetrust/1795620000000_scope_confirmation_retry_tenant_uniqueness')
  const retryUp = readFileSync(join(retryDir, 'up.sql'), 'utf8')
  const retryDown = readFileSync(join(retryDir, 'down.sql'), 'utf8')

  it('archives and deletes duplicate retries in one statement', () => {
    expect(retryDown).toMatch(/removed_retries AS\s*\(\s*DELETE FROM/)
    expect(retryDown).toMatch(/RETURNING retries\.\*/)
    expect(retryDown.split('INSERT INTO safetrust.escrow_confirmation_retries_rollback_archive').length - 1).toBe(1)
    expect(retryDown.split('DELETE FROM safetrust.escrow_confirmation_retries AS retries').length - 1).toBe(1)
  })

  it('restores archived retries without overwriting live progress', () => {
    expect(retryUp).toContain('WHERE NOT EXISTS')
    expect(retryUp).toMatch(/ON CONFLICT \(tenant_id, tx_hash, escrow_action\) DO NOTHING/)
  })
})

describe('hotel column normalization migration', () => {
  const hotelDir = join(__dirname, '../../../migrations/hotel_industry/1795620000002_normalize_hotel_columns')
  const hotelUp = readFileSync(join(hotelDir, 'up.sql'), 'utf8')
  const hotelDown = readFileSync(join(hotelDir, 'down.sql'), 'utf8')

  it('repairs blank names before enforcing the non-empty name constraint', () => {
    const repair = hotelUp.indexOf("SET name = 'Hotel ' || id::text")
    const constraint = hotelUp.indexOf('ADD CONSTRAINT hotels_name_length')
    expect(repair).toBeGreaterThanOrEqual(0)
    expect(constraint).toBeGreaterThan(repair)
  })

  it('rejects lossy rollback values before changing the legacy columns', () => {
    const preflight = hotelDown.indexOf('RAISE EXCEPTION')
    const firstUpdate = hotelDown.indexOf('UPDATE hotel_industry.hotels')
    expect(hotelDown).toContain('CHAR_LENGTH(name) > 20')
    expect(hotelDown).toContain('CHAR_LENGTH(description) > 50')
    expect(hotelDown).toContain("CHAR_LENGTH(CONCAT_WS(', ', address_line, city)) > 50")
    expect(hotelDown).toContain('country_code IS NOT NULL')
    expect(preflight).toBeGreaterThanOrEqual(0)
    expect(firstUpdate).toBeGreaterThan(preflight)
    expect(hotelDown).not.toContain('LEFT(')
  })
})

describe('property search schema migration', () => {
  const searchDir = join(__dirname, '../../../migrations/safetrust/1795630000000_fix_search_apartments_schema')
  const searchUp = readFileSync(join(searchDir, 'up.sql'), 'utf8')
  const searchDown = readFileSync(join(searchDir, 'down.sql'), 'utf8')

  it('treats NULL max_guests as unlimited capacity', () => {
    expect(searchUp).toMatch(/capacity_filter IS NULL\s+OR max_guests IS NULL\s+OR max_guests >= capacity_filter/)
  })

  it('restores the search function against the table present during rollback', () => {
    expect(searchDown).toContain('FROM safetrust.apartments')
    expect(searchDown).not.toContain('FROM public.apartments')
  })
})
