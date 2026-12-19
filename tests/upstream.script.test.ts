import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildAll105ConnectorsFixture,
  enforceMaxSourceLoc,
  findSourceLocViolations,
  findUnexpectedFixtureWarnings,
  hasBuilderFailure,
  hasExpectedNegativeFailure,
  parseArgs,
} from '../scripts/check-upstream.mjs';

const CHECK_UPSTREAM_SCRIPT = fileURLToPath(new URL('../scripts/check-upstream.mjs', import.meta.url));

test('hasBuilderFailure parses single-line ok, multi-line warning-interrupted ok, exceptions, and non-zero exits', () => {
  const esc = String.fromCharCode(0x1b);

  // Single-line ok with ANSI codes
  assert.equal(
    hasBuilderFailure(
      {
        status: 0,
        stdout: `${esc}[94m[1/1]: ${esc}[90m/kb-check/cases/a/a.scs - ${esc}[32mok${esc}[0m\nClean state...\n`,
        stderr: '',
      },
      'a.scs',
    ),
    false,
  );

  // Multi-line warning printed between `<file> - ` and `\nok`
  assert.equal(
    hasBuilderFailure(
      {
        status: 0,
        stdout: [
          `[1/1]: /kb-check/cases/a/warn.scs - [12:00:00][Warning]: Deprecated keynode`,
          `[12:00:00][Warning]: Second line`,
          `ok`,
          `Clean state...`,
        ].join('\n'),
        stderr: '',
      },
      'warn.scs',
    ),
    false,
  );

  // Explicit failed line with ExceptionParseError
  assert.equal(
    hasBuilderFailure(
      {
        status: 1,
        stdout: `[1/1]: /kb-check/cases/bad/bad.scs - failed\nExceptionParseError: unexpected token\n`,
        stderr: '',
      },
      'bad.scs',
    ),
    true,
  );

  // Status 0 but ExceptionParseError or live `Parse error at line ...` in output still counts as failure
  assert.equal(
    hasBuilderFailure(
      {
        status: 0,
        stdout: `[1/1]: /kb-check/cases/bad/bad.scs - ok\nExceptionInvalidType: bad type\n`,
        stderr: '',
      },
      'bad.scs',
    ),
    true,
  );
  assert.equal(
    hasBuilderFailure(
      {
        status: 0,
        stdout: `[1/1]: /kb-check/cases/bad/bad.scs - ok\nParse error at line 1,2: token recognition error\n`,
        stderr: '',
      },
      'bad.scs',
    ),
    true,
  );

  // Status 0 with 0 compiled files (e.g. skipped double-extension file) must count as failure
  assert.equal(
    hasBuilderFailure(
      {
        status: 0,
        stdout: `Build knowledge base from sources...\nClean state...\n`,
        stderr: '',
      },
      'missing.scs',
    ),
    true,
  );

  // Multi-line warning followed by `failed`
  assert.equal(
    hasBuilderFailure(
      {
        status: 0,
        stdout: `[1/1]: /kb-check/cases/a/warn.scs - [12:00:00][Warning]: something\nfailed\n`,
        stderr: '',
      },
      'warn.scs',
    ),
    true,
  );

  // Process spawn error
  assert.equal(hasBuilderFailure({ status: null, error: new Error('ENOENT') }, 'a.scs'), true);
});

test('hasExpectedNegativeFailure distinguishes real Parse error / ExceptionParseError from Docker/runner errors', () => {
  const realLiveParseError = {
    status: 1,
    stdout: `[1/1]: /kb-check/cases/_negative-guard/invalid.scs - failed\nParse error at line 1,2: token recognition error at: '-/'\nClean state...\n`,
    stderr: '',
  };
  assert.equal(hasExpectedNegativeFailure(realLiveParseError, 'invalid.scs'), true);

  const realExceptionParseError = {
    status: 1,
    stdout: `[1/1]: /kb-check/cases/_neg/invalid.scs - failed\nExceptionParseError: line 1, 3 unexpected '-/>'\n`,
    stderr: '',
  };
  assert.equal(hasExpectedNegativeFailure(realExceptionParseError, 'invalid.scs'), true);

  // Docker startup failure (exit=125) or missing binary (exit=127) must NEVER pass a negative self-test
  assert.equal(
    hasExpectedNegativeFailure(
      { status: 125, stdout: '', stderr: 'docker: Error response from daemon' },
      'invalid.scs',
    ),
    false,
  );
  assert.equal(
    hasExpectedNegativeFailure({ status: 127, stdout: '', stderr: 'sc-builder: command not found' }, 'invalid.scs'),
    false,
  );
  assert.equal(
    hasExpectedNegativeFailure({ status: null, error: new Error('ENOENT'), stdout: '', stderr: '' }, 'invalid.scs'),
    false,
  );

  // Failure without ExceptionParseError (e.g. volume mount error) must NOT pass a negative self-test
  assert.equal(
    hasExpectedNegativeFailure({ status: 1, stdout: 'Sources path is invalid.\n', stderr: '' }, 'invalid.scs'),
    false,
  );

  // Accepted file must NOT pass a negative self-test
  assert.equal(
    hasExpectedNegativeFailure(
      { status: 0, stdout: '[1/1]: /kb-check/cases/_neg/invalid.scs - ok\n', stderr: '' },
      'invalid.scs',
    ),
    false,
  );
});

test('enforceMaxSourceLoc and findSourceLocViolations enforce <= 500 LOC on src/*.{ts,tsx}', () => {
  const root = mkdtempSync(join(tmpdir(), 'ostis-loc-test-'));
  try {
    mkdirSync(join(root, 'src/nested'), { recursive: true });
    writeFileSync(join(root, 'src/ok.ts'), `${'const x = 1;\n'.repeat(5)}`, 'utf8');
    writeFileSync(join(root, 'src/nested/ignored.txt'), `${'long\n'.repeat(20)}`, 'utf8');
    assert.deepEqual(findSourceLocViolations(5, root), []);
    assert.doesNotThrow(() => enforceMaxSourceLoc(5, root));

    writeFileSync(join(root, 'src/nested/too_big.tsx'), `${'export const y = 2;\n'.repeat(6)}`, 'utf8');
    const violations = findSourceLocViolations(5, root);
    assert.deepEqual(violations, [{ file: 'src/nested/too_big.tsx', lines: 6 }]);
    assert.throws(
      () => enforceMaxSourceLoc(5, root),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('limit 5 LOC') &&
        err.message.includes('src/nested/too_big.tsx: 6 LOC'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildAll105ConnectorsFixture preserves all 105 connectors with 0 warnings and findUnexpectedFixtureWarnings flags strict violations', () => {
  const fixture = buildAll105ConnectorsFixture();
  assert.equal(fixture.connectorPairCount, 105);
  assert.equal(fixture.distinctConnectorTypes, 54);
  assert.deepEqual(fixture.warnings, []);
  assert.equal(fixture.strictZeroWarnings, true);
  assert.deepEqual(findUnexpectedFixtureWarnings([fixture]), []);

  const violations = findUnexpectedFixtureWarnings([
    {
      id: 'legacy-ok',
      group: 'legacy-gwf',
      source: 'test1.gwf',
      scsText: 'a -> b;;\n',
      warnings: ['missing parent'],
      strictZeroWarnings: false,
    },
    {
      id: 'strict-bad',
      group: 'spec-docs',
      source: 'spec.md',
      scsText: 'a -> b;;\n',
      warnings: ['unexpected warning'],
      strictZeroWarnings: true,
    },
  ]);
  assert.deepEqual(violations, [{ id: 'strict-bad', source: 'spec.md', warnings: ['unexpected warning'] }]);
});

test('parseArgs and CLI reject unknown flags with exit code 2', () => {
  const parsed = parseArgs(['--require-builder', '--skip-check', '--external-kb=/tmp/kb']);
  assert.equal(parsed.requireBuilder, true);
  assert.equal(parsed.skipCheck, true);
  assert.equal(parsed.externalKbDir, '/tmp/kb');
  assert.equal(parsed.help, false);

  assert.throws(
    () => parseArgs(['--bogus-flag']),
    (err: unknown) => err instanceof Error && /Unknown argument: --bogus-flag/.test(err.message),
  );

  const cliBad = spawnSync(process.execPath, [CHECK_UPSTREAM_SCRIPT, '--bogus-flag'], { encoding: 'utf8' });
  assert.equal(cliBad.status, 2);
  assert.match(cliBad.stderr, /Unknown argument: --bogus-flag/);
});
