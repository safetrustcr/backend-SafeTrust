/**
 * Integration suite: needs a live PostgreSQL with
 * `1796700000000_mpp_postgres_store` applied (see README).
 *
 * Uses its own config because the unit run deliberately ignores
 * `tests/integration/`.
 */
const base = require('./jest.config.js');

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  ...base,
  roots: ['<rootDir>/tests/integration'],
  testPathIgnorePatterns: ['/node_modules/'],
}
