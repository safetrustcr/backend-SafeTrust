import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { extractMarkdownLinksFromText, runDocsCheck } from './check-docs.mts';

for (const [name, marker] of [['backtick', '`'], ['tilde', '~']]) {
  test(`ignores links inside ${name} fences until a matching fence of sufficient length`, () => {
    const text = [
      marker.repeat(4) + 'md',
      '[hidden](example.md)',
      marker.repeat(3),
      '[still hidden](short.md)',
      marker.repeat(5),
      '[visible](guide.md)',
    ].join('\n');

    assert.deepEqual(extractMarkdownLinksFromText(text), [{ lineNumber: 6, target: 'guide.md' }]);
  });
}

test('extracts inline, full, collapsed and shortcut links with their source lines', () => {
  const text = [
    '[inline](intro.md "Introduction") and `[example](ignored.md)`',
    '[full][Getting   Started]',
    '[install][]',
    '[faq]',
    '`[faq]` and `[install][]`',
    '',
    '[getting started]: start.md',
    '[install]: setup.md',
    '[faq]: questions.md',
  ].join('\r\n');

  assert.deepEqual(extractMarkdownLinksFromText(text), [
    { lineNumber: 1, target: 'intro.md' },
    { lineNumber: 2, target: 'start.md' },
    { lineNumber: 3, target: 'setup.md' },
    { lineNumber: 4, target: 'questions.md' },
  ]);
});

test('skips external URLs, email links and same-page anchors', () => {
  const text = [
    '[site](https://example.com) [email](mailto:team@example.com) [heading](#intro)',
    '[remote][external]',
    '[external]: http://example.com',
    '[local](guide.md#intro)',
  ].join('\n');

  assert.deepEqual(extractMarkdownLinksFromText(text), [{ lineNumber: 4, target: 'guide.md#intro' }]);
});

function createRepo(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safetrust-docs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'docs'));
  return root;
}

test('reports a missing docs index', (t) => {
  const root = createRepo(t);
  assert.deepEqual(runDocsCheck(root).errors, ['Missing docs/README.md index file.']);
});

test('reports pages missing from the docs index', (t) => {
  const root = createRepo(t);
  fs.writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n');
  fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '# Guide\n');

  assert.deepEqual(runDocsCheck(root).errors, [
    'docs/README.md is missing an index entry for: docs/guide.md',
  ]);
});

test('reports the file and original line number of a broken relative link', (t) => {
  const root = createRepo(t);
  fs.writeFileSync(path.join(root, 'docs', 'README.md'), '[Guide](guide.md)');
  fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '# Guide\n\n[Setup](missing.md)');

  assert.deepEqual(runDocsCheck(root).errors, [
    'docs/guide.md:3: broken relative link target "missing.md"',
  ]);
});

test('accepts a clean index with nested pages and repository-relative links', (t) => {
  const root = createRepo(t);
  fs.mkdirSync(path.join(root, 'docs', 'guides'));
  fs.writeFileSync(path.join(root, 'README.md'), '[Docs](docs/README.md)');
  fs.writeFileSync(path.join(root, 'docs', 'README.md'), '[Setup](guides/setup.md#intro)');
  fs.writeFileSync(path.join(root, 'docs', 'guides', 'setup.md'), '[Home](/README.md)');

  assert.deepEqual(runDocsCheck(root), { errors: [], indexableCount: 1, checkedCount: 3 });
});
