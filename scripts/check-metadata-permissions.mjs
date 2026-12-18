#!/usr/bin/env node
/**
 * check-metadata-permissions.mjs
 *
 * Guards the Hasura metadata of the tenant directories against two mistakes
 * that no other check catches until `hasura metadata apply` runs against a
 * live database, or worse, until a guest reads data that is not theirs:
 *
 *   1. a table file is not listed in its directory's tables.yaml, or
 *      tables.yaml lists a file that does not exist;
 *   2. a table that must stay read-only for guests grows an insert, update or
 *      delete permission, exposes a column that is internal bookkeeping, or
 *      loses the X-Hasura-User-Id filter that keeps rows owner-scoped.
 *
 * Dependency free on purpose: it runs in CI without `npm ci`.
 *
 * Usage: node scripts/check-metadata-permissions.mjs
 * Exit code 0 when every rule holds, 1 with a list of the violations.
 */
import fs from 'node:fs';
import path from 'node:path';

const METADATA_ROOT = path.join('metadata', 'tenants');

/**
 * Tables whose permissions are security sensitive.
 *
 * - `writableRoles` lists the roles that may ever write. Empty means the table
 *   is written by the webhook service only, so no role may have an insert,
 *   update or delete permission.
 * - `guestHiddenColumns` are internal bookkeeping (ownership tokens,
 *   idempotency keys, retry counters, raw provider payloads) and must never
 *   reach the client.
 * - `guestMustFilterOn` requires the guest select filter to reference the
 *   session variable, so a query can never widen past the owner's rows.
 */
const RULES = [
  {
    tenant: 'safetrust',
    table: 'x402_settlements',
    writableRoles: [],
    guestHiddenColumns: [
      'claim_token',
      'idempotency_key',
      'error',
      'attempts',
      'metadata',
    ],
    guestMustFilterOn: 'X-Hasura-User-Id',
  },
];

const WRITE_PERMISSION_KEYS = [
  'insert_permissions',
  'update_permissions',
  'delete_permissions',
];

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n');
}

/** Lines of one top-level key block, excluding the key line itself. */
function topLevelBlock(lines, key) {
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return null;
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    block.push(lines[i]);
  }
  return block;
}

/**
 * Reads the `select_permissions` list into `{ role, columns, filterLines }`
 * entries. The metadata files keep one role per `- role:` item, which is all
 * this check needs; it does not try to be a general YAML parser.
 */
function selectPermissions(lines) {
  const block = topLevelBlock(lines, 'select_permissions');
  if (!block) return [];

  const entries = [];
  let current = null;
  let mode = null;

  for (const line of block) {
    const roleMatch = line.match(/^\s*-\s*role:\s*(\S+)\s*$/);
    if (roleMatch) {
      current = { role: roleMatch[1], columns: [], filterLines: [] };
      entries.push(current);
      mode = null;
      continue;
    }
    if (!current) continue;

    if (/^\s*columns:\s*$/.test(line)) {
      mode = 'columns';
      continue;
    }
    if (/^\s*filter:\s*(.*)$/.test(line)) {
      mode = 'filter';
      const inline = line.replace(/^\s*filter:\s*/, '').trim();
      if (inline) current.filterLines.push(inline);
      continue;
    }
    if (/^\s*(comment|allow_aggregations|computed_fields|preset):/.test(line)) {
      mode = null;
      continue;
    }

    if (mode === 'columns') {
      const column = line.match(/^\s*-\s*([A-Za-z0-9_]+)\s*$/);
      if (column) current.columns.push(column[1]);
    } else if (mode === 'filter') {
      current.filterLines.push(line.trim());
    }
  }

  return entries;
}

function checkTenant(tenant) {
  const problems = [];
  const tablesDir = path.join(METADATA_ROOT, tenant, 'databases', 'tables');
  const indexPath = path.join(tablesDir, 'tables.yaml');

  if (!fs.existsSync(indexPath)) {
    problems.push(`${tenant}: missing ${indexPath}`);
    return problems;
  }

  const included = readLines(indexPath)
    .map((line) => line.match(/^-\s*"!include\s+(\S+)"\s*$/))
    .filter(Boolean)
    .map((match) => match[1]);

  const present = fs
    .readdirSync(tablesDir)
    .filter((name) => name.endsWith('.yaml') && name !== 'tables.yaml');

  for (const file of present) {
    if (!included.includes(file)) {
      problems.push(`${tenant}: ${file} is not listed in tables.yaml`);
    }
  }
  for (const file of included) {
    if (!fs.existsSync(path.join(tablesDir, file))) {
      problems.push(`${tenant}: tables.yaml includes missing file ${file}`);
    }
  }

  for (const rule of RULES.filter((entry) => entry.tenant === tenant)) {
    const file = path.join(tablesDir, `public_${rule.table}.yaml`);
    if (!fs.existsSync(file)) {
      problems.push(`${tenant}: ${rule.table} is expected at ${file}`);
      continue;
    }

    const lines = readLines(file);
    const tableName = lines
      .map((line) => line.match(/^\s{2}name:\s*(\S+)\s*$/))
      .filter(Boolean)
      .map((match) => match[1])[0];
    if (tableName !== rule.table) {
      problems.push(
        `${tenant}: ${file} tracks "${tableName}" instead of "${rule.table}"`,
      );
    }

    for (const key of WRITE_PERMISSION_KEYS) {
      if (lines.some((line) => line === `${key}:`)) {
        problems.push(
          `${tenant}: ${rule.table} declares ${key}; writes go through the webhook routes`,
        );
      }
    }

    const guest = selectPermissions(lines).find((entry) => entry.role === 'guest');
    if (!guest) {
      problems.push(`${tenant}: ${rule.table} has no guest select permission`);
      continue;
    }

    for (const column of rule.guestHiddenColumns) {
      if (guest.columns.includes(column)) {
        problems.push(
          `${tenant}: ${rule.table} exposes "${column}" to guests`,
        );
      }
    }

    const filter = guest.filterLines.join(' ');
    if (filter.length === 0) {
      problems.push(
        `${tenant}: ${rule.table} has no guest filter; a guest could read every row`,
      );
    } else if (!filter.includes(rule.guestMustFilterOn)) {
      problems.push(
        `${tenant}: ${rule.table} guest filter does not use ${rule.guestMustFilterOn}`,
      );
    }
  }

  return problems;
}

export function checkMetadataPermissions() {
  const tenants = fs
    .readdirSync(METADATA_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  return tenants.flatMap((tenant) => checkTenant(tenant));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let problems;
  try {
    problems = checkMetadataPermissions();
  } catch (error) {
    console.error(`metadata permissions: ${error.message}`);
    process.exit(1);
  }

  if (problems.length > 0) {
    console.error('metadata permissions: failed');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  console.log('metadata permissions: ok');
}
