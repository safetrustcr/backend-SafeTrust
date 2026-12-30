/**
 * Integration suite: needs a live PostgreSQL with
 * `1796700000000_mpp_postgres_store` applied (see README).
 *
 * Uses its own config because the unit run deliberately ignores
 * `tests/integration/`.
 */
import type { JestConfigWithTsJest } from 'ts-jest'
import base from './jest.config.mts'

const config: JestConfigWithTsJest = {
  ...base,
  roots: ['<rootDir>/tests/integration'],
  testPathIgnorePatterns: ['/node_modules/'],
}

export default config
