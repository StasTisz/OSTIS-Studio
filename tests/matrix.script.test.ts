import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkTestMatrix,
  findBareAssertThrows,
  parseArgs,
  parseMatrixTables,
  verifyLiveT4Runners,
} from '../scripts/check-test-matrix.mjs';
import { checkGolden, resolveGoldenPath } from './helpers/golden.ts';

const MATRIX_SCRIPT = fileURLToPath(new URL('../scripts/check-test-matrix.mjs', import.meta.url));

function createValidWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ostis-matrix-test-'));
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'tests/helpers'), { recursive: true });
  mkdirSync(join(root, 'scripts'), { recursive: true });

  writeFileSync(
    join(root, 'tests/unit.test.ts'),
    `import assert from 'node:assert/strict';\nassert.throws(() => { throw new Error('boom'); }, /boom/);\n`,
    'utf8',
  );
  writeFileSync(
    join(root, 'tests/live.test.ts'),
    `const url = process.env['OSTIS_LIVE_WS_URL'];\nexport const ok = Boolean(url);\n`,
    'utf8',
  );
  writeFileSync(join(root, 'tests/helpers/helper.ts'), `export const helper = 1;\n`, 'utf8');
  writeFileSync(join(root, 'scripts/tool.mjs'), `// runs sc-builder\nexport const tool = 1;\n`, 'utf8');

  writeFileSync(
    join(root, 'docs/verification-matrix.md'),
    [
      '# Matrix',
      '',
      '## 1. Методология',
      '| Уровень | Название |',
      '| :--- | :--- |',
      '| `T4` | Live |',
      '',
      '## 2. Текущий срез покрытия (`2` тест-файла, `2` теста + `1` скрипт)',
      '| Волна аудита | Область | Файлов | Статус |',
      '| :--- | :--- | ---: | :--- |',
      '| H5 | All | `2` | `🟢 Strong` |',
      '',
      '## 3. Покрытие',
      '| Модуль | Тест-файл / Скрипт | Оракул | Статус | Что доказывает |',
      '| :--- | :--- | :--- | :--- | :--- |',
      '| Unit | `tests/unit.test.ts` (`1`) | `T2 + T1` | `🟢 Strong` | Unit _(живой `T4` в live.test.ts)_ |',
      '| Live | `tests/live.test.ts` (`1`) | `T4 + T2` | `🟢 Strong` | Live WS |',
      '| Tool | `scripts/tool.mjs` | `T4` | `🟢 Strong` | Live sc-builder |',
      '',
      '## 9. Хелперы',
      '| Файл | Роль | Сверка | Статус |',
      '| :--- | :--- | :--- | :--- |',
      '| `tests/helpers/helper.ts` | Helper | — | `🟢 Strong` |',
      '',
      '## 10. Явно непокрытые области (`⚪ Missing`)',
      '| Область | Статус | План |',
      '| :--- | :--- | :--- |',
      '| React UI | `⚪ Missing` | Playwright |',
      '',
    ].join('\n'),
    'utf8',
  );
  return root;
}

test('parseArgs and CLI handle valid flags, --help, and reject bad options with exit code 2', () => {
  assert.deepEqual(parseArgs(['--matrix', 'm.md', '--tests-dir=t', '--scripts-dir', 's', '--allow-audit-needed']), {
    matrixPath: 'm.md',
    testsDir: 't',
    scriptsDir: 's',
    allowAuditNeeded: true,
    help: false,
  });
  assert.equal(parseArgs(['--help']).help, true);

  assert.throws(
    () => parseArgs(['--matrix']),
    (err: unknown) => err instanceof Error && /Missing value for --matrix/.test(err.message),
  );
  assert.throws(
    () => parseArgs(['--unknown']),
    (err: unknown) => err instanceof Error && /Unknown argument: --unknown/.test(err.message),
  );

  const cliHelp = spawnSync(process.execPath, [MATRIX_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(cliHelp.status, 0);
  assert.match(cliHelp.stdout, /Usage: node scripts\/check-test-matrix\.mjs/);

  const cliBad = spawnSync(process.execPath, [MATRIX_SCRIPT, '--unknown'], { encoding: 'utf8' });
  assert.equal(cliBad.status, 2);
  assert.match(cliBad.stderr, /Unknown argument: --unknown/);
});

test('findBareAssertThrows catches bare 0/1-arg throws/rejects and ignores comments, strings, templates, regexes, and division', () => {
  const sample = [
    '// assert.throws(inLineComment)',
    '/* assert.rejects(inBlockComment) */',
    "const s1 = 'assert.throws(inSingleQuote)';",
    'const s2 = "assert.rejects(inDoubleQuote)";',
    'const s3 = `assert.throws(inTemplateText)`;',
    'assert.throws(() => 10 / 2, /foo, bar\\)/);',
    'const q = x / y; assert.throws(() => fn(/a, b\\)/), /ok/);',
    'assert.throws(onlyOne);', // line 8 -> bare!
    'assert.throws(trailingComma,);', // line 9 -> bare!
    'assert.rejects();', // line 10 -> bare!
    'const s4 = `nested ${assert.rejects(insideTemplateExpr)}`;', // line 11 -> bare!
    'assert.throws(() => { assert.throws(innerBare); }, /outer/);', // line 12 -> inner bare!
  ].join('\n');

  const hits = findBareAssertThrows('fake.test.ts', sample);
  assert.deepEqual(hits, [
    { file: 'fake.test.ts', line: 8, call: 'assert.throws', argCount: 1 },
    { file: 'fake.test.ts', line: 9, call: 'assert.throws', argCount: 1 },
    { file: 'fake.test.ts', line: 10, call: 'assert.rejects', argCount: 0 },
    { file: 'fake.test.ts', line: 11, call: 'assert.rejects', argCount: 1 },
    { file: 'fake.test.ts', line: 12, call: 'assert.throws', argCount: 1 },
  ]);
});

test('parseMatrixTables and verifyLiveT4Runners inspect only coverage tables and the Оракул column', () => {
  const root = createValidWorkspace();
  try {
    const md = readFileSync(join(root, 'docs/verification-matrix.md'), 'utf8');
    const rows = parseMatrixTables(md);
    // 3 rows in Section 3 + 1 row in Section 9 + 1 row in Section 10 = 5 rows (Sections 1 & 2 skipped)
    assert.equal(rows.length, 5);
    assert.equal(rows.filter((r) => r.isMissingSection).length, 1);
    assert.deepEqual(verifyLiveT4Runners(rows, root), []);

    // Marking unit.test.ts as T4 in Оракул must fail even though unit.test.ts exists
    const badRows = rows.map((r) => (r.fileRefs.includes('tests/unit.test.ts') ? { ...r, oracleCell: 'T4' } : r));
    const t4Violations = verifyLiveT4Runners(badRows, root);
    assert.equal(t4Violations.length, 1);
    assert.match(t4Violations[0] ?? '', /T4 oracle has no live runner/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkTestMatrix enforces all 6 invariants on temp workspaces and CLI returns exit 0/1 accordingly', () => {
  const root = createValidWorkspace();
  try {
    // Baseline clean workspace passes
    const clean = checkTestMatrix({ rootDir: root });
    assert.equal(clean.ok, true);
    assert.deepEqual(clean.violations, []);
    assert.deepEqual(clean.stats, { testFiles: 2, scripts: 1, helpers: 1, coverageRows: 4 });

    // CLI exit 0 on clean workspace
    const cliOk = spawnSync(process.execPath, [MATRIX_SCRIPT], { cwd: root, encoding: 'utf8' });
    assert.equal(cliOk.status, 0);
    assert.match(cliOk.stdout, /Test matrix OK/);

    // Inject all 6 violation classes simultaneously
    writeFileSync(join(root, 'tests/orphan.test.ts'), `assert.throws(() => 1);\n`, 'utf8'); // Check 1, 4, 5
    writeFileSync(join(root, 'scripts/untracked.mjs'), `export const x = 1;\n`, 'utf8'); // Check 1, 5
    writeFileSync(join(root, 'tests/helpers/unlisted.ts'), `export const u = 1;\n`, 'utf8'); // Check 6
    const brokenMd = readFileSync(join(root, 'docs/verification-matrix.md'), 'utf8')
      .replace('| `T2 + T1` | `🟢 Strong` |', '| `T4` | `⚪ Audit needed` |') // Check 2 & 3
      .replace('| `tests/helpers/helper.ts` |', '| `tests/helpers/helper.ts`, `tests/ghost.test.ts` |'); // Check 1 broken link
    writeFileSync(join(root, 'docs/verification-matrix.md'), brokenMd, 'utf8');

    const failed = checkTestMatrix({ rootDir: root });
    assert.equal(failed.ok, false);
    assert.ok(failed.violations.some((v) => /Check 1 \(untracked file\): "tests\/orphan\.test\.ts"/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 1 \(untracked file\): "scripts\/untracked\.mjs"/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 1 \(broken link\).*tests\/ghost\.test\.ts/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 2 \(audit needed\)/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 3 \(T4 honesty\)/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 4 \(Anti-Fake Rule 1\).*tests\/orphan\.test\.ts:1/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 5.*test files/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 5.*scripts/.test(v)));
    assert.ok(failed.violations.some((v) => /Check 6 \(helper path\): "tests\/helpers\/unlisted\.ts"/.test(v)));

    // --allow-audit-needed clears ONLY the audit-needed violation while keeping other checks active
    const allowedAudit = checkTestMatrix({ rootDir: root, allowAuditNeeded: true });
    assert.equal(
      allowedAudit.violations.some((v) => /Check 2 \(audit needed\)/.test(v)),
      false,
    );
    assert.ok(allowedAudit.violations.some((v) => /Check 4/.test(v)));

    // CLI exit 1 on failing workspace
    const cliFail = spawnSync(process.execPath, [MATRIX_SCRIPT], { cwd: root, encoding: 'utf8' });
    assert.equal(cliFail.status, 1);
    assert.match(cliFail.stderr, /FAIL: Check 1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tests/helpers/golden.ts blocks path traversal, blocks UPDATE_GOLDEN=1 under CI=true, and gives actionable missing-file errors', () => {
  assert.throws(
    () => resolveGoldenPath('../secret.txt'),
    (err: unknown) => err instanceof Error && /escapes golden directory/.test(err.message),
  );
  assert.throws(
    () => resolveGoldenPath(''),
    (err: unknown) => err instanceof Error && /escapes golden directory/.test(err.message),
  );

  const tmpGolden = mkdtempSync(join(tmpdir(), 'ostis-golden-helper-'));
  const prevUpdate = process.env['UPDATE_GOLDEN'];
  const prevCi = process.env['CI'];
  try {
    delete process.env['UPDATE_GOLDEN'];
    delete process.env['CI'];
    assert.throws(
      () => checkGolden('missing.txt', 'hello', tmpGolden),
      (err: unknown) =>
        err instanceof Error && /Golden file "missing\.txt" is missing.*UPDATE_GOLDEN=1/.test(err.message),
    );

    process.env['UPDATE_GOLDEN'] = '1';
    process.env['CI'] = 'true';
    assert.throws(
      () => checkGolden('new.txt', 'hello', tmpGolden),
      (err: unknown) => err instanceof Error && /UPDATE_GOLDEN=1 is forbidden when CI=true/.test(err.message),
    );

    delete process.env['CI'];
    checkGolden('new.txt', 'hello', tmpGolden);
    delete process.env['UPDATE_GOLDEN'];
    checkGolden('new.txt', 'hello', tmpGolden);
  } finally {
    if (prevUpdate === undefined) delete process.env['UPDATE_GOLDEN'];
    else process.env['UPDATE_GOLDEN'] = prevUpdate;
    if (prevCi === undefined) delete process.env['CI'];
    else process.env['CI'] = prevCi;
    rmSync(tmpGolden, { recursive: true, force: true });
  }
});
