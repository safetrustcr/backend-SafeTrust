import type { JestConfigWithTsJest } from 'ts-jest'

/** Integration tests: need MPP_SESSION_TEST_DATABASE_URL (a disposable database). */
const config: JestConfigWithTsJest = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.integration.test.ts'],
  testTimeout: 60000,
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }] },
}

export default config
