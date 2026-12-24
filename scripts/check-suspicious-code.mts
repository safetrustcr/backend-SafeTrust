import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const BIDI_REGEX = /[\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/;

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cjs', '.cts']);
const STRICT_ZERO_WIDTH_EXTS = new Set(['.sql', '.sh', '.yaml', '.yml']);
const LONG_LINE_SKIP_EXTS = new Set(['.md', '.svg', '.graphql']);

type FindingRule =
  | 'bidi-control'
  | 'zero-width'
  | 'long-line'
  | 'dangerous-runtime-api'
  | 'encoded-payload'
  | 'pipe-to-shell'
  | 'unchecked-download'
  | 'dangerous-migration-sql'
  | 'hasura-empty-permission';

type Finding = {
  file: string;
  line: number;
  rule: FindingRule;
  message: string;
};

type CheckResult = {
  findings: Finding[];
  notices: string[];
};

type ShellCommand = {
  words: string[];
  separatorBefore: string;
};

type LineEntry = {
  lineNumber: number;
  text: string;
};

type DownloadState = {
  checksumVerified: boolean;
  reviewed: boolean;
};

type CheckFilesOptions = {
  cwd?: string;
};

const CODE_EXEC_PATTERNS = [
  { name: 'dynamic eval', regex: new RegExp('\\bev' + 'al\\s*\\(') },
  { name: 'dynamic Function', regex: new RegExp('\\bnew\\s+Fun' + 'ction\\s*\\(') },
  { name: 'child' + '_process', regex: new RegExp('child' + '_process') },
  {
    name: 'vm module',
    regex: new RegExp(
      '(?:require\\s*\\(\\s*[\'"](?:node:)?vm[\'"]\\s*\\)|\\bfrom\\s+[\'"](?:node:)?vm[\'"])',
    ),
  },
];

const BASE64_BLOB_REGEX = /[A-Za-z0-9+/]{198,}[A-Za-z0-9+/=]{3,}/;
const BASE64_DECODER_REGEX = new RegExp(
  '(?:\\bat' + 'ob\\b|Buffer\\.fr' + 'om\\b|\\bev' + 'al\\b|base64\\s+(?:-d|--decode)\\b)',
);

const PIPE_TO_SHELL_REGEX = /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba)?sh\b/;

const DANGEROUS_SQL_PATTERNS: Array<{
  name: string;
  regex: RegExp;
  allowInCreateExtensions?: boolean;
}> = [
  { name: 'SECURITY DEFINER', regex: /\bSECURITY\s+DEFINER\b/i },
  { name: 'GRANT', regex: /\bGRANT\b/i },
  { name: 'ALTER ROLE', regex: /\bALTER\s+ROLE\b/i },
  { name: 'CREATE ROLE', regex: /\bCREATE\s+ROLE\b/i },
  { name: 'COPY ... PROGRAM', regex: /\bCOPY\b[^;]*\bPROGRAM\b/i },
  { name: 'CREATE EXTENSION', regex: /\bCREATE\s+EXTENSION\b/i, allowInCreateExtensions: true },
  { name: 'DROP SCHEMA', regex: /\bDROP\s+SCHEMA\b/i },
];

function normalizePath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

function isBinaryContent(content: string): boolean {
  return content.includes('\u0000');
}

function stripJsStringLiterals(lines: string[]): string[] {
  let mode = 'code';
  let quote: string | null = null;
  let escaped = false;
  const templateExpressions: number[] = [];

  return lines.map((line) => {
    let out = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      const next = line[i + 1];

      if (mode === 'lineComment') {
        out += line.slice(i);
        break;
      }

      if (mode === 'blockComment') {
        if (ch === '*' && next === '/') {
          out += '*/';
          i += 2;
          mode = 'code';
        } else {
          out += ch;
          i += 1;
        }
        continue;
      }

      if (mode === 'single' || mode === 'double') {
        out += ' ';
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
          mode = 'code';
        }
        i += 1;
        continue;
      }

      if (mode === 'template') {
        out += ' ';
        if (escaped) {
          escaped = false;
          i += 1;
        } else if (ch === '\\') {
          escaped = true;
          i += 1;
        } else if (ch === '`') {
          mode = 'code';
          i += 1;
        } else if (ch === '$' && next === '{') {
          out += ' ';
          templateExpressions.push(1);
          mode = 'code';
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }

      if (ch === '/' && next === '/') {
        mode = 'lineComment';
        out += line.slice(i);
        break;
      }
      if (ch === '/' && next === '*') {
        mode = 'blockComment';
        out += '/*';
        i += 2;
        continue;
      }

      if (ch === "'" || ch === '"') {
        quote = ch;
        mode = ch === "'" ? 'single' : 'double';
        out += ' ';
      } else if (ch === '`') {
        mode = 'template';
        out += ' ';
      } else {
        if (templateExpressions.length > 0) {
          const currentExpression = templateExpressions.length - 1;
          if (ch === '{') templateExpressions[currentExpression] += 1;
          if (ch === '}') {
            templateExpressions[currentExpression] -= 1;
            if (templateExpressions[currentExpression] === 0) {
              templateExpressions.pop();
              mode = 'template';
            }
          }
        }
        out += ch;
      }
      i += 1;
    }

    if (mode === 'lineComment') {
      mode = 'code';
    } else if (mode === 'single' || mode === 'double') {
      if (!escaped) {
        quote = null;
        mode = 'code';
      }
      escaped = false;
    } else if (mode === 'template') {
      escaped = false;
    }
    return out;
  });
}

function stripSqlComments(line: string): string {
  // Remove -- comments and single-line /* ... */ comments.
  return line.replace(/\/\*.*?\*\//g, ' ').replace(/--.*$/, '');
}

function findSqlStatementEnd(sqlText: string, startOffset: number): number {
  let quote: string | null = null;
  let dollarQuote: string | null = null;

  for (let i = startOffset; i < sqlText.length; i += 1) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];

    if (dollarQuote) {
      if (sqlText.startsWith(dollarQuote, i)) {
        i += dollarQuote.length - 1;
        dollarQuote = null;
      }
      continue;
    }

    if (quote) {
      if (ch === quote && next === quote) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else if (ch === '\\') {
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '$') {
      dollarQuote = sqlText.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0] ?? null;
      if (dollarQuote) i += dollarQuote.length - 1;
    } else if (ch === ';') {
      return i + 1;
    }
  }

  return sqlText.length;
}

function isSensitiveNoticePath(normPath: string): boolean {
  const base = path.posix.basename(normPath);
  if (normPath === 'webhook/package.json') return true;
  if (base === '.npmrc') return true;
  if (normPath.startsWith('bin/')) return true;
  if (/^metadata\/[^/]+\.sh$/.test(normPath)) return true;
  if (normPath === 'start.sh') return true;
  if (/^(?:webhook\/)?Dockerfile/.test(normPath)) return true;
  if (/^docker-compose.*\.ya?ml$/.test(normPath)) return true;
  if (normPath.startsWith('.github/')) return true;
  return false;
}

function isShellOrDockerfileTarget(normPath: string): boolean {
  return (
    normPath.startsWith('bin/') ||
    /^metadata\/[^/]+\.sh$/.test(normPath) ||
    normPath === 'start.sh' ||
    /^(?:webhook\/)?Dockerfile/.test(normPath)
  );
}

function isCodeExecTarget(normPath: string): boolean {
  const ext = path.posix.extname(normPath).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return false;
  return (
    normPath.startsWith('webhook/src/') ||
    normPath.startsWith('scripts/') ||
    normPath.startsWith('tests/karate/src/')
  );
}

function isSecurityReviewedLine(line: string): boolean {
  return /#\s*security-reviewed:\s*\S+/i.test(line);
}

function isStandaloneSecurityReviewMarker(line: string): boolean {
  return /^\s*#\s*security-reviewed:\s*\S+/i.test(line);
}

function tokenizeShellCommands(line: string): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let words: string[] = [];
  let word = '';
  let wordStarted = false;
  let quote: string | null = null;
  let escaped = false;
  let separatorBefore = '';

  const pushWord = () => {
    if (!wordStarted) return;
    words.push(word);
    word = '';
    wordStarted = false;
  };
  const pushCommand = (separator = separatorBefore) => {
    pushWord();
    if (words.length > 0) commands.push({ words, separatorBefore: separator });
    words = [];
    separatorBefore = '';
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (escaped) {
        word += ch;
        escaped = false;
      } else if (ch === '\\' && quote !== "'") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        word += ch;
      }
      wordStarted = true;
      continue;
    }

    if (ch === '\\' && i + 1 < line.length) {
      word += line[i + 1];
      wordStarted = true;
      i += 1;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      wordStarted = true;
    } else if (ch === '#' && !wordStarted) {
      break;
    } else if (/\s/.test(ch)) {
      pushWord();
    } else if (ch === ';' || ch === '|' || ch === '&') {
      pushCommand();
      if (line[i + 1] === ch && (ch === '|' || ch === '&')) i += 1;
      separatorBefore = ch;
    } else if (ch === '>' && !wordStarted) {
      pushWord();
      words.push(line[i + 1] === '>' ? '>>' : '>');
      if (line[i + 1] === '>') i += 1;
      wordStarted = false;
    } else {
      word += ch;
      wordStarted = true;
    }
  }
  pushCommand();

  return commands.map((command) => {
    if (command.words[0]?.toUpperCase() === 'RUN') {
      command.words.shift();
    }
    return command;
  }).filter((command) => command.words.length > 0);
}

function commandName(words: string[]): string {
  let index = 0;
  while (['command', 'env', 'sudo'].includes(path.posix.basename(words[index] ?? ''))) {
    index += 1;
  }
  return path.posix.basename(words[index] ?? '').toLowerCase();
}

function normalizeArtifactPath(value: string): string {
  return path.posix.normalize(value.replaceAll('\\', '/').replace(/^['"]|['"]$/g, ''));
}

function downloadArtifactPath(words: string[]): string | null {
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (['-o', '--output', '-O', '--output-document'].includes(word)) {
      return words[i + 1] ? normalizeArtifactPath(words[i + 1]) : null;
    }
    if (word.startsWith('--output=')) {
      return normalizeArtifactPath(word.slice('--output='.length));
    }
    if (word.startsWith('-o') && word.length > 2) {
      return normalizeArtifactPath(word.slice(2));
    }
    if (word === '>' || word === '>>') {
      return words[i + 1] ? normalizeArtifactPath(words[i + 1]) : null;
    }
  }

  const url = words.find((word) => /^https?:\/\//i.test(word));
  if (!url) return null;
  try {
    return normalizeArtifactPath(path.posix.basename(new URL(url).pathname));
  } catch {
    return normalizeArtifactPath(path.posix.basename(url.split(/[?#]/, 1)[0]));
  }
}

function checksumArtifactPaths(words: string[]): string[] {
  return words
    .map((word) => word.match(/(?:^|\s)[A-Za-z0-9+/=]{3,}\s+\*?([^\s]+)\s*$/)?.[1])
    .filter((artifact): artifact is string => artifact !== undefined)
    .map(normalizeArtifactPath);
}

function checkDownloadChmodOperations(
  normPath: string,
  entries: LineEntry[],
  findings: Finding[],
  notices: string[],
  precedingLine = '',
): void {
  const downloads = new Map<string, DownloadState>();
  let previousLine = precedingLine;

  for (const entry of entries) {
    const commands = tokenizeShellCommands(entry.text);

    for (let i = 0; i < commands.length; i += 1) {
      const { words, separatorBefore } = commands[i];
      const executable = commandName(words);

      if (executable === 'curl' || executable === 'wget') {
        const artifact = downloadArtifactPath(words);
        if (!artifact) continue;
        downloads.set(artifact, {
          checksumVerified: words.includes('--checksum'),
          reviewed:
            isSecurityReviewedLine(entry.text) ||
            isStandaloneSecurityReviewMarker(previousLine),
        });
        continue;
      }

      if (['sha256sum', 'shasum', 'md5sum'].includes(executable)) {
        const checkMode = words.includes('-c') || words.includes('--check');
        const previous = commands[i - 1];
        if (checkMode && separatorBefore === '|' && previous) {
          for (const artifact of checksumArtifactPaths(previous.words)) {
            const download = downloads.get(artifact);
            if (download) download.checksumVerified = true;
          }
        }
        continue;
      }

      if (executable !== 'chmod' || !words.includes('+x')) continue;
      const modeIndex = words.indexOf('+x');
      const targets = words
        .slice(modeIndex + 1)
        .filter((word) => !word.startsWith('-') && word !== '>' && word !== '>>')
        .map(normalizeArtifactPath);

      for (const target of targets) {
        const download = downloads.get(target);
        if (!download) continue;
        downloads.delete(target);

        if (
          download.checksumVerified ||
          download.reviewed ||
          isSecurityReviewedLine(entry.text) ||
          isStandaloneSecurityReviewMarker(previousLine)
        ) {
          if (!download.checksumVerified) {
            notices.push(
              `${normPath}:${entry.lineNumber}: security-reviewed download chmod +x allowed`,
            );
          }
        } else {
          findings.push({
            file: normPath,
            line: entry.lineNumber,
            rule: 'unchecked-download',
            message: 'Download followed by chmod +x without checksum verification',
          });
        }
      }
    }
    previousLine = entry.text;
  }
}

function checkShellAndDockerDownloads(
  normPath: string,
  lines: string[],
  findings: Finding[],
  notices: string[],
): void {
  const isDockerfile = path.posix.basename(normPath).startsWith('Dockerfile');

  if (isDockerfile) {
    // Group logical RUN instructions so `RUN chmod +x ./start.sh` is not conflated
    // with an earlier checksum-verified download RUN block.
    const blocks: Array<{ startLine: number; lines: LineEntry[] }> = [];
    let currentBlock: { startLine: number; lines: LineEntry[] } | null = null;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const lineNumber = idx + 1;
      if (/^\s*RUN\b/i.test(line)) {
        if (currentBlock) blocks.push(currentBlock);
        currentBlock = { startLine: lineNumber, lines: [{ lineNumber, text: line }] };
      } else if (currentBlock) {
        const prev = currentBlock.lines[currentBlock.lines.length - 1].text;
        if (/\\\s*$/.test(prev)) {
          currentBlock.lines.push({ lineNumber, text: line });
        } else {
          blocks.push(currentBlock);
          currentBlock = null;
        }
      }
    }
    if (currentBlock) blocks.push(currentBlock);

    for (const block of blocks) {
      const prevLine = block.startLine > 1 ? lines[block.startLine - 2] : '';

      for (const entry of block.lines) {
        if (PIPE_TO_SHELL_REGEX.test(entry.text)) {
          const lineReviewed =
            /#\s*security-reviewed:\s*\S+/i.test(entry.text) ||
            (entry.lineNumber > 1 &&
              /#\s*security-reviewed:\s*\S+/i.test(lines[entry.lineNumber - 2]));
          if (lineReviewed) {
            notices.push(`${normPath}:${entry.lineNumber}: security-reviewed pipe-to-shell allowed`);
          } else {
            findings.push({
              file: normPath,
              line: entry.lineNumber,
              rule: 'pipe-to-shell',
              message: 'Pipe-to-shell download (curl/wget | sh) is not allowed',
            });
          }
        }
      }

      checkDownloadChmodOperations(normPath, block.lines, findings, notices, prevLine);
    }
    return;
  }

  // Shell scripts in bin/, metadata/*.sh, start.sh
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;
    if (line.trim().startsWith('#')) continue;

    if (PIPE_TO_SHELL_REGEX.test(line)) {
      if (/#\s*security-reviewed:\s*\S+/i.test(line)) {
        notices.push(`${normPath}:${lineNumber}: security-reviewed pipe-to-shell allowed`);
      } else {
        findings.push({
          file: normPath,
          line: lineNumber,
          rule: 'pipe-to-shell',
          message: 'Pipe-to-shell download (curl/wget | sh) is not allowed',
        });
      }
    }
  }

  checkDownloadChmodOperations(
    normPath,
    lines.map((text, idx) => ({ lineNumber: idx + 1, text })),
    findings,
    notices,
  );
}

function checkHasuraPermissions(
  normPath: string,
  lines: string[],
  findings: Finding[],
  notices: string[],
): void {
  for (let idx = 0; idx < lines.length; idx += 1) {
    const itemStart = lines[idx].match(/^(\s*)-\s+/);
    if (!itemStart) continue;

    const itemIndent = itemStart[1].length;
    let itemEnd = idx + 1;
    while (itemEnd < lines.length) {
      const line = lines[itemEnd];
      if (/^\s*(?:#.*)?$/.test(line)) {
        itemEnd += 1;
        continue;
      }
      const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
      if (indent < itemIndent || (indent === itemIndent && /^\s*-\s+/.test(line))) {
        break;
      }
      itemEnd += 1;
    }

    const roleMatch = lines
      .slice(idx, itemEnd)
      .map((line) => {
        const match = line.match(
          /^(\s*)(-\s*)?role:\s*['"]?([A-Za-z0-9_.-]+)['"]?\s*(?:#.*)?$/,
        );
        if (!match) return null;
        const roleIndent = match[1].length;
        const isCurrentItemRole = match[2]
          ? roleIndent === itemIndent
          : roleIndent === itemIndent + 2;
        return isCurrentItemRole ? match : null;
      })
      .find(Boolean);
    if (!roleMatch || roleMatch[3] === 'admin') continue;

    for (let entryLine = idx; entryLine < itemEnd; entryLine += 1) {
      const line = lines[entryLine];
      const childItem = entryLine > idx && line.match(/^(\s*)-\s+/);
      if (childItem && childItem[1].length > itemIndent) {
        const childIndent = childItem[1].length;
        entryLine += 1;
        while (entryLine < itemEnd) {
          if (!/^\s*(?:#.*)?$/.test(lines[entryLine])) {
            const indent = lines[entryLine].match(/^(\s*)/)?.[1].length ?? 0;
            if (indent <= childIndent) break;
          }
          entryLine += 1;
        }
        entryLine -= 1;
        continue;
      }

      if (/^\s*(?:filter|check):\s*\{\s*\}/.test(line)) {
        if (/#\s*security-reviewed:\s*\S+/i.test(line)) {
          notices.push(
            `${normPath}:${entryLine + 1}: security-reviewed empty permission for role "${roleMatch[3]}" allowed`,
          );
        } else {
          findings.push({
            file: normPath,
            line: entryLine + 1,
            rule: 'hasura-empty-permission',
            message: `Non-admin role "${roleMatch[3]}" uses empty permission ({})`,
          });
        }
      }
    }
  }
}

export function checkFileContent(filePath: string, content: string): CheckResult {
  const normPath = normalizePath(filePath);
  const findings: Finding[] = [];
  const notices: string[] = [];

  if (isSensitiveNoticePath(normPath)) {
    notices.push(`⚠️ Sensitive file modified (review closely): ${normPath}`);
  }

  if (isBinaryContent(content)) {
    return { findings, notices };
  }

  const lines = content.split(/\r?\n/);
  const ext = path.posix.extname(normPath).toLowerCase();
  const base = path.posix.basename(normPath);
  const skipLongLine = base === 'package-lock.json' || LONG_LINE_SKIP_EXTS.has(ext);
  const isJsTs = JS_TS_EXTS.has(ext);
  const isStrictZeroWidth = STRICT_ZERO_WIDTH_EXTS.has(ext);
  const checkCodeExec = isCodeExecTarget(normPath);
  const jsCodeLines = isJsTs ? stripJsStringLiterals(lines) : null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;

    // 1. Bidi control characters
    if (BIDI_REGEX.test(line)) {
      findings.push({
        file: normPath,
        line: lineNumber,
        rule: 'bidi-control',
        message: 'Hidden Unicode bidirectional control character detected',
      });
    }

    // 2. Zero-width characters
    if (isStrictZeroWidth) {
      if (ZERO_WIDTH_REGEX.test(line)) {
        findings.push({
          file: normPath,
          line: lineNumber,
          rule: 'zero-width',
          message: 'Zero-width Unicode character detected',
        });
      }
    } else if (isJsTs && jsCodeLines !== null) {
      if (ZERO_WIDTH_REGEX.test(jsCodeLines[idx])) {
        findings.push({
          file: normPath,
          line: lineNumber,
          rule: 'zero-width',
          message: 'Zero-width Unicode character detected outside string literals',
        });
      }
    }

    // 3. Long source line > 500 characters
    if (!skipLongLine && line.length > 500) {
      findings.push({
        file: normPath,
        line: lineNumber,
        rule: 'long-line',
        message: `Line exceeds 500 characters (${line.length} chars)`,
      });
    }

    // 4. Dynamic code execution / process spawning in JS/TS paths
    if (checkCodeExec) {
      for (const pattern of CODE_EXEC_PATTERNS) {
        if (pattern.regex.test(line)) {
          findings.push({
            file: normPath,
            line: lineNumber,
            rule: 'dangerous-runtime-api',
            message: `Disallowed runtime API (${pattern.name}) in ${normPath}`,
          });
        }
      }
    }

    // 5. Large base64 blob (>200 chars) near decoder/eval
    if (BASE64_BLOB_REGEX.test(line)) {
      const start = Math.max(0, idx - 3);
      const end = Math.min(lines.length - 1, idx + 3);
      const windowText = lines.slice(start, end + 1).join('\n');
      if (BASE64_DECODER_REGEX.test(windowText)) {
        findings.push({
          file: normPath,
          line: lineNumber,
          rule: 'encoded-payload',
          message: 'Long base64 string (>200 chars) near decoder or execution call',
        });
      }
    }
  }

  // 6. Shell & Dockerfile download checks
  if (isShellOrDockerfileTarget(normPath)) {
    checkShellAndDockerDownloads(normPath, lines, findings, notices);
  }

  // 7. Dangerous SQL in migrations/**/*.sql
  if (normPath.startsWith('migrations/') && ext === '.sql') {
    const isCreateExtMigration = /_create_[a-z0-9_]*extensions?(\/|$)/.test(normPath);
    const sqlText = lines.map((line) => stripSqlComments(line)).join('\n');
    for (const rule of DANGEROUS_SQL_PATTERNS) {
      if (rule.allowInCreateExtensions && isCreateExtMigration) continue;
      const regex = new RegExp(rule.regex.source, `${rule.regex.flags}g`);
      for (const match of sqlText.matchAll(regex)) {
        const startOffset = match.index;
        if (startOffset === undefined) {
          throw new Error('SQL pattern match is missing its source index');
        }
        const lineNumber = sqlText.slice(0, startOffset).split('\n').length;
        const statementEndOffset = findSqlStatementEnd(sqlText, startOffset);
        const endLineNumber = sqlText.slice(0, statementEndOffset).split('\n').length;
        const reviewMatch = lines
          .slice(lineNumber - 1, endLineNumber)
          .map((line) => line.match(/--\s*security-reviewed:\s*(.+)$/i))
          .find(Boolean);

        if (reviewMatch) {
          notices.push(
            `${normPath}:${lineNumber}: security-reviewed SQL (${rule.name}) — ${reviewMatch[1].trim()}`,
          );
        } else {
          findings.push({
            file: normPath,
            line: lineNumber,
            rule: 'dangerous-migration-sql',
            message: `Disallowed migration SQL (${rule.name}) without "-- security-reviewed: <reason>"`,
          });
        }
      }
    }
  }

  // 8. Hasura permissions in metadata/**/*.yaml
  if (normPath.startsWith('metadata/') && (ext === '.yaml' || ext === '.yml')) {
    checkHasuraPermissions(normPath, lines, findings, notices);
  }

  return { findings, notices };
}

export function checkFiles(
  filePaths: string[],
  options: CheckFilesOptions = {},
): CheckResult {
  const cwd = options.cwd ?? process.cwd();
  const allFindings: Finding[] = [];
  const allNotices: string[] = [];

  for (const rawPath of filePaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const fullPath = path.resolve(cwd, trimmed);

    let content: string;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch (err: unknown) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') {
        continue;
      }
      throw err;
    }

    const { findings, notices } = checkFileContent(trimmed, content);
    allFindings.push(...findings);
    allNotices.push(...notices);
  }

  return { findings: allFindings, notices: allNotices };
}

function runCli(): void {
  const args = process.argv.slice(2);
  let useStdin = false;
  let summaryFile = process.env.GITHUB_STEP_SUMMARY || '';
  const files: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--stdin') {
      useStdin = true;
    } else if (args[i] === '--summary-file' && i + 1 < args.length) {
      summaryFile = args[i + 1];
      i += 1;
    } else {
      files.push(args[i]);
    }
  }

  if (useStdin) {
    const stdinText = fs.readFileSync(0, 'utf8');
    for (const line of stdinText.split(/\r?\n/)) {
      if (line.trim()) files.push(line.trim());
    }
  }

  const { findings, notices } = checkFiles(files);

  if (notices.length > 0) {
    for (const notice of notices) {
      console.log(notice);
    }
    if (summaryFile) {
      const md = [
        '### Suspicious-Code Check Notices',
        '',
        ...notices.map((n) => `- ${n}`),
        '',
      ].join('\n');
      fs.appendFileSync(summaryFile, md, 'utf8');
    }
  }

  if (findings.length > 0) {
    console.error('Suspicious-code check failed:');
    for (const f of findings) {
      console.error(`  ${f.file}:${f.line}: [${f.rule}] ${f.message}`);
    }
    if (summaryFile) {
      const md = [
        '### Suspicious-Code Check Failures',
        '',
        ...findings.map((f) => `- \`${f.file}:${f.line}\` (**${f.rule}**): ${f.message}`),
        '',
      ].join('\n');
      fs.appendFileSync(summaryFile, md, 'utf8');
    }
    process.exit(1);
  }

  console.log(`Suspicious-code check passed across ${files.length} changed file(s).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
