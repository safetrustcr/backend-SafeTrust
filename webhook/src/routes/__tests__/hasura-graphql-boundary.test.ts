import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'

// The webhook reaches PostgreSQL only through `pg` (db/pool.ts and the SQL
// repositories). Hasura is the frontend's API, with user tokens and
// permissions; the webhook must not send it GraphQL, least of all with the
// admin secret, which bypasses every permission (#808).

const SRC_DIR = join(__dirname, '..', '..')

const FORBIDDEN: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Hasura GraphQL endpoint', pattern: /\/v1\/graphql/ },
  { name: 'Hasura admin secret header', pattern: /x-hasura-admin-secret/i },
  { name: 'Hasura GraphQL client', pattern: /\bhasura(?:Tenant)?Request\b/ },
  {
    name: 'import of a removed Hasura client module',
    pattern: /(['"])[./]*(?:[^'"]*\/)?(?:services\/hasura|tenant-scoped-hasura)\1/,
  },
]

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : sourceFiles(fullPath)
    }
    return /\.ts$/.test(entry.name) ? [fullPath] : []
  })
}

describe('Hasura GraphQL boundary', () => {
  it('finds webhook sources to check', () => {
    expect(sourceFiles(SRC_DIR).length).toBeGreaterThan(0)
  })

  it('detects each forbidden pattern', () => {
    expect(FORBIDDEN[0].pattern.test("fetch('http://graphql-engine:8080/v1/graphql')")).toBe(true)
    expect(FORBIDDEN[1].pattern.test("'X-Hasura-Admin-Secret': secret")).toBe(true)
    expect(FORBIDDEN[2].pattern.test('await hasuraTenantRequest(tenantId, q)')).toBe(true)
    expect(FORBIDDEN[3].pattern.test("import { x } from '../services/hasura'")).toBe(true)
  })

  it('no file under webhook/src sends GraphQL to Hasura', () => {
    const offenders = sourceFiles(SRC_DIR).flatMap((file) => {
      const source = readFileSync(file, 'utf8')
      return FORBIDDEN.filter(({ pattern }) => pattern.test(source)).map(
        ({ name }) => `${relative(SRC_DIR, file)}: ${name}`
      )
    })

    expect(offenders).toEqual([])
  })
})
