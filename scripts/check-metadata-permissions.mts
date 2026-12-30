#!/usr/bin/env node
/**
 * check-metadata-permissions.mts
 *
 * Guards the Hasura metadata of the tenant directories against two mistakes
 * that no other check catches until `hasura metadata apply` runs against a
 * live database, or worse, until a guest reads data that is not theirs:
 *
 *   1. a table file is not listed in its directory's tables.yaml, or
 *      tables.yaml lists a file that does not exist;
 *   2. a table that must stay read-only for guests grows an insert, update or
 *      delete permission, exposes a column that is internal bookkeeping, or
 *      loses the hold.user_id = X-Hasura-User-Id filter that keeps rows
 *      owner-scoped.
 *
 * Dependency free on purpose: it runs in CI without `npm ci`.
 *
 * It is not a general YAML parser, so it refuses syntax it cannot read instead
 * of silently treating it as safe: an unparsable column list, a flow-style
 * guest filter or a nested filter branch is reported as a problem, not
 * skipped. The metadata files keep one role per `- role:` item in block style,
 * which is what this check reads.
 *
 * Usage: node scripts/check-metadata-permissions.mts
 * Exit code 0 when every rule holds, 1 with a list of the violations.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface Rule {
  tenant: string;
  table: string;
  guestHiddenColumns: string[];
  guestFilterPath: string[];
  guestMustFilterOn: string;
}

interface TopLevelEntry {
  key: string;
  value: string;
  block: string[];
}

interface SelectPermission {
  role: string;
  columns: string[];
  columnsError: string | null;
  filterValue: string | null;
  filterLines: string[];
}

type ParsedColumns =
  | { columns: string[]; error?: undefined }
  | { error: string };

type ParsedColumn = { value: string; error?: undefined } | { error: string };

const METADATA_ROOT = path.join("metadata", "tenants");

/**
 * Tables whose permissions are security sensitive.
 *
 * - `guestHiddenColumns` are internal bookkeeping (ownership tokens,
 *   idempotency keys, retry counters, raw provider payloads) and must never
 *   reach the client. No rule allows a role to write: every insert, update or
 *   delete permission on a listed table is a failure, because the webhook
 *   service is the only writer.
 * - `guestFilterPath` is the relationship chain the guest filter must follow,
 *   and `guestMustFilterOn` the session variable its leaf must be compared to.
 *   The filter has to be exactly that chain: one extra branch (`_or`, `_and`,
 *   `_not`) would let a guest read rows it does not own.
 */
const RULES: Rule[] = [
  {
    tenant: "safetrust",
    table: "x402_settlements",
    guestHiddenColumns: [
      "claim_token",
      "idempotency_key",
      "error",
      "attempts",
      "metadata",
    ],
    guestFilterPath: ["hold", "user_id"],
    guestMustFilterOn: "X-Hasura-User-Id",
  },
];

const WRITE_PERMISSION_KEYS = [
  "insert_permissions",
  "update_permissions",
  "delete_permissions",
];

function readLines(file: string): string[] {
  return fs.readFileSync(file, "utf8").split("\n");
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * `value # comment` -> `value`; a value that is only a comment becomes ''.
 * A `#` inside a quoted scalar is not a comment, so the scan tracks quotes.
 */
function stripTrailingComment(value: string): string {
  let quote: string | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote) {
      if (quote === '"' && char === "\\") {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

const YAML_ESCAPES: Record<string, string> = {
  0: "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\x85",
  _: "\xa0",
  L: "\u2028",
  P: "\u2029",
};

/**
 * `"claim_token"` and `'claim_token'` both -> `claim_token`, with the escapes a
 * quoted scalar can carry decoded. Hasura reads `"claim\x5ftoken"` as
 * `claim_token`, so a name that keeps its backslash would slip past the
 * hidden-column comparison; an escape that cannot be decoded throws instead of
 * being compared verbatim.
 */
function unquote(token: string): string {
  const trimmed = token.trim();
  const match = trimmed.match(/^(['"])([\s\S]*)\1$/);
  if (!match) return trimmed;
  const quote = match[1];
  const body = match[2];
  if (quote === "'") return body.replace(/''/g, "'");
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) {
      throw new Error(`unterminated escape in "${trimmed}"`);
    }
    if (next === "x" || next === "u" || next === "U") {
      const width = next === "x" ? 2 : next === "u" ? 4 : 8;
      const hex = body.slice(i + 2, i + 2 + width);
      if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) {
        throw new Error(`bad \\${next} escape in "${trimmed}"`);
      }
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 1 + width;
      continue;
    }
    if (!Object.hasOwn(YAML_ESCAPES, next)) {
      throw new Error(`unsupported escape \\${next} in "${trimmed}"`);
    }
    out += YAML_ESCAPES[next];
    i += 1;
  }
  return out;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `unquote` for the column lists, where a bad escape is a reported failure. */
function unquoteColumn(token: string): ParsedColumn {
  try {
    return { value: unquote(token) };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/** `[]` declares no permission; anything else under the key declares one. */
function isEmptyFlowSequence(value: string): boolean {
  return /^\[\s*\]$/.test(value);
}

/**
 * Top-level keys of a metadata file, with the value written on the key line
 * (already stripped of a trailing comment) and the lines nested under it.
 * A key written as `update_permissions: # restricted` still has to count as
 * declaring that permission, so the key line is matched on the key itself.
 */
function topLevelKeys(lines: string[]): TopLevelEntry[] {
  const entries: TopLevelEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0 || indentOf(line) !== 0) continue;
    // `update_permissions :` is valid YAML, so whitespace before the colon is
    // part of the declaration and must not hide the key from the checker.
    const match = line.match(/^("[^"]*"|'[^']*'|[A-Za-z0-9_]+)[ \t]*:(.*)$/);
    if (!match) continue;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim().length === 0) {
        block.push(lines[j]);
        continue;
      }
      if (indentOf(lines[j]) === 0) break;
      block.push(lines[j]);
    }
    entries.push({
      key: unquote(match[1]),
      value: stripTrailingComment(match[2]),
      block,
    });
  }
  return entries;
}

function findTopLevel(lines: string[], key: string): TopLevelEntry | null {
  return topLevelKeys(lines).find((entry) => entry.key === key) ?? null;
}

/**
 * Lines nested one level under `index`, up to the next line at or above it.
 * With `indentlessSequences`, a block sequence written at the parent's own
 * indentation (`columns:` then `- id` on the next line) counts as nested too;
 * YAML allows that form, and dropping it would read the list as empty.
 */
function nestedLines(
  lines: string[],
  index: number,
  options: { indentlessSequences?: boolean } = {},
): string[] {
  const base = indentOf(lines[index]);
  const nested: string[] = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.length === 0) {
      nested.push(lines[i]);
      continue;
    }
    // A comment has no indentation meaning in YAML, so it must not end the
    // block: `- id`, `# bookkeeping`, `- claim_token` is still one sequence.
    if (trimmed.startsWith("#")) {
      nested.push(lines[i]);
      continue;
    }
    const indent = indentOf(lines[i]);
    if (indent <= base) {
      if (
        !options.indentlessSequences ||
        indent !== base ||
        !/^-\s/.test(lines[i].trim())
      ) {
        break;
      }
      nested.push(lines[i]);
      continue;
    }
    nested.push(lines[i]);
  }
  return nested;
}

/** `[id, "claim_token"]` -> ['id', 'claim_token'], or null when not a plain list. */
function parseFlowSequence(value: string): string[] | null {
  const match = value.match(/^\[(.*)\]$/);
  if (!match) return null;
  const body = match[1].trim();
  if (body.length === 0) return [];
  const items = body.split(",");
  const columns: string[] = [];
  for (const item of items) {
    const token = item.trim();
    if (token.length === 0) return null;
    if (/[[\]{}]/.test(token)) return null;
    if (
      token.startsWith("!") ||
      token.startsWith("&") ||
      token.startsWith("*")
    ) {
      return null;
    }
    const decoded = unquoteColumn(token);
    if (decoded.error !== undefined) return null;
    columns.push(decoded.value);
  }
  return columns;
}

/**
 * Reads a `columns:` value in the block or the flow representation.
 * Returns `{ columns }` or `{ error }`; an unreadable value is never reported
 * as an empty allowlist, because an empty allowlist would hide every leak.
 */
function parseColumns(value: string, nested: string[]): ParsedColumns {
  if (value.length > 0) {
    if (value.startsWith("[")) {
      const columns = parseFlowSequence(value);
      if (!columns) {
        return { error: "column list is flow style and cannot be parsed" };
      }
      return { columns };
    }
    return { error: `cannot parse columns value "${value}"` };
  }

  const columns: string[] = [];
  for (const line of nested) {
    if (line.trim().length === 0 || line.trim().startsWith("#")) continue;
    const item = line.match(/^\s*-\s*(.+?)\s*$/);
    if (!item) {
      return { error: "column entry is not a plain list item" };
    }
    const token = stripTrailingComment(item[1]);
    if (/[[\]{}]/.test(token)) {
      return { error: "column entry is not a plain scalar" };
    }
    if (
      token.startsWith("!") ||
      token.startsWith("&") ||
      token.startsWith("*")
    ) {
      return { error: "column entry uses a YAML tag, anchor or alias" };
    }
    const decoded = unquoteColumn(token);
    if (decoded.error !== undefined) return { error: decoded.error };
    columns.push(decoded.value);
  }
  if (columns.length === 0) {
    // `columns:` with no readable items is null in YAML, not an empty
    // allowlist; report it instead of letting every column look allowed.
    return { error: "column list is block style but has no readable items" };
  }
  return { columns };
}

/**
 * Reads the `select_permissions` list into `{ role, columnsError, columns,
 * filterValue, filterLines }` entries: one per `- role:` item.
 */
function selectPermissions(lines: string[]): SelectPermission[] {
  const block = findTopLevel(lines, "select_permissions");
  if (!block) return [];

  const entries: { role: string; lines: string[] }[] = [];
  let current: { role: string; lines: string[] } | null = null;

  for (const line of block.block) {
    const roleMatch = line.match(/^\s*-\s*role:\s*(\S+)\s*$/);
    if (roleMatch) {
      current = {
        role: unquote(roleMatch[1]),
        lines: [],
      };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
  }

  return entries.map((entry) => {
    const columnsIndex = entry.lines.findIndex((line) =>
      /^\s*columns:(.*)$/.test(line),
    );
    const filterIndex = entry.lines.findIndex((line) =>
      /^\s*filter:(.*)$/.test(line),
    );

    let columns: string[] = [];
    let columnsError: string | null = null;
    if (columnsIndex === -1) {
      columnsError = "no columns key, so the readable columns are unknown";
    } else {
      const rawValue = stripTrailingComment(
        entry.lines[columnsIndex].replace(/^\s*columns:/, ""),
      );
      const parsed = parseColumns(
        rawValue,
        nestedLines(entry.lines, columnsIndex, { indentlessSequences: true }),
      );
      if (parsed.error !== undefined) {
        columnsError = parsed.error;
      } else {
        columns = parsed.columns;
      }
    }

    let filterValue: string | null = null;
    let filterLines: string[] = [];
    if (filterIndex !== -1) {
      filterValue = stripTrailingComment(
        entry.lines[filterIndex].replace(/^\s*filter:/, ""),
      );
      filterLines = nestedLines(entry.lines, filterIndex);
    }

    return {
      role: entry.role,
      columns,
      columnsError,
      filterValue,
      filterLines,
    };
  });
}

/**
 * The guest filter has to resolve to `<path>.…: X-Hasura-User-Id` and nothing
 * else. A filter that also carries another branch (`_or: [...]`, a bare
 * `status: {_eq: settled}`, …) passes a substring search but admits rows the
 * caller does not own, so only the exact chain is accepted.
 */
function ownershipFilterProblem(
  entry: SelectPermission,
  rule: Rule,
): string | null {
  const expected = `${rule.guestFilterPath.join(".")} = ${rule.guestMustFilterOn}`;

  if (entry.filterValue === null) {
    return `has no guest filter; a guest could read every row (expected ${expected})`;
  }
  if (entry.filterValue.length > 0) {
    if (entry.filterValue === "{}") {
      return `has an empty guest filter, so a guest could read every row (expected ${expected})`;
    }
    return `writes its guest filter in flow style ("${entry.filterValue}"), which cannot be checked; write it as ${expected}`;
  }

  const steps = entry.filterLines
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith("#"))
    .map((line) => ({ indent: indentOf(line), text: line.trim() }));

  const chain = [...rule.guestFilterPath, "_eq"];
  if (steps.length !== chain.length) {
    return `guest filter does not restrict every branch to ${expected}`;
  }

  let previousIndent = -1;
  for (let i = 0; i < chain.length; i += 1) {
    const step = steps[i];
    const isLeaf = i === chain.length - 1;
    const match = step.text.match(/^([A-Za-z0-9_]+):(?:\s*(.*))?$/);
    if (!match || unquote(match[1]) !== chain[i]) {
      return `guest filter does not restrict every branch to ${expected}`;
    }
    if (isLeaf) {
      const leaf = unquote((match[2] ?? "").trim());
      if (leaf !== rule.guestMustFilterOn) {
        return `guest filter compares ${rule.guestFilterPath.join(".")} to "${leaf}" instead of ${rule.guestMustFilterOn}`;
      }
    } else {
      if ((match[2] ?? "").trim().length > 0) {
        return `guest filter does not restrict every branch to ${expected}`;
      }
      if (step.indent <= previousIndent) {
        return `guest filter does not nest ${expected}`;
      }
      previousIndent = step.indent;
    }
  }

  return null;
}

function checkTenant(tenant: string): string[] {
  const problems: string[] = [];
  const tablesDir = path.join(METADATA_ROOT, tenant, "databases", "tables");
  const indexPath = path.join(tablesDir, "tables.yaml");

  if (!fs.existsSync(indexPath)) {
    problems.push(`${tenant}: missing ${indexPath}`);
    return problems;
  }

  const included = readLines(indexPath)
    // A trailing comment (`- "!include missing.yaml" # table removed`) is valid
    // YAML; without allowing it the entry is dropped and never validated. The
    // scalar may be double or single quoted, so both forms are read.
    .map((line) => {
      const match = line.match(
        /^-\s*(?:"(!include\s+[^"]+)"|'(!include\s+[^']+)')\s*(?:#.*)?$/,
      );
      if (!match) return null;
      return (match[1] ?? match[2]).replace(/^!include\s+/, "");
    })
    .filter((file) => file !== null);

  const present = fs
    .readdirSync(tablesDir)
    .filter((name) => name.endsWith(".yaml") && name !== "tables.yaml");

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
      .filter((match) => match !== null)
      .map((match) => unquote(match[1]))[0];
    if (tableName !== rule.table) {
      problems.push(
        `${tenant}: ${file} tracks "${tableName}" instead of "${rule.table}"`,
      );
    }

    for (const entry of topLevelKeys(lines)) {
      if (!WRITE_PERMISSION_KEYS.includes(entry.key)) continue;
      if (isEmptyFlowSequence(entry.value)) continue;
      problems.push(
        `${tenant}: ${rule.table} declares ${entry.key}; writes go through the webhook routes`,
      );
    }

    const guest = selectPermissions(lines).find(
      (entry) => entry.role === "guest",
    );
    if (!guest) {
      problems.push(`${tenant}: ${rule.table} has no guest select permission`);
      continue;
    }

    if (guest.columnsError) {
      problems.push(
        `${tenant}: ${rule.table} guest columns cannot be checked: ${guest.columnsError}`,
      );
    } else {
      for (const column of rule.guestHiddenColumns) {
        if (guest.columns.includes(column)) {
          problems.push(
            `${tenant}: ${rule.table} exposes "${column}" to guests`,
          );
        }
      }
    }

    const filterProblem = ownershipFilterProblem(guest, rule);
    if (filterProblem) {
      problems.push(`${tenant}: ${rule.table} ${filterProblem}`);
    }
  }

  return problems;
}

export function checkMetadataPermissions(): string[] {
  const tenants = fs
    .readdirSync(METADATA_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  return tenants.flatMap((tenant) => checkTenant(tenant));
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isEntrypoint()) {
  let problems: string[];
  try {
    problems = checkMetadataPermissions();
  } catch (error) {
    console.error(`metadata permissions: ${errorMessage(error)}`);
    process.exit(1);
  }

  if (problems.length > 0) {
    console.error("metadata permissions: failed");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  console.log("metadata permissions: ok");
}
