import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectCorpusFiles,
  evaluateKnownIssues,
  parseBuilderBatchOutput,
  parseRepoPathFile,
  toStagedRelName,
  type KnownIssueEntry,
  type MetasystemFailure,
} from '../scripts/check-metasystem.mjs';

const CHECK_METASYSTEM_SCRIPT = fileURLToPath(new URL('../scripts/check-metasystem.mjs', import.meta.url));

test('collectCorpusFiles honors repo.path includes, nested .path files, comments, and !-exclusions', () => {
  const root = mkdtempSync(join(tmpdir(), 'ostis-metasystem-test-'));
  try {
    mkdirSync(join(root, 'sc-models/kb/included'), { recursive: true });
    mkdirSync(join(root, 'sc-models/kb/excluded/nested'), { recursive: true });
    mkdirSync(join(root, 'sc-models/extra'), { recursive: true });
    mkdirSync(join(root, 'ignored-outside'), { recursive: true });

    writeFileSync(join(root, 'sc-models/kb/included/a.scs'), 'a -> b;;\n', 'utf8');
    writeFileSync(join(root, 'sc-models/kb/included/diagram.gwf'), '<GWF/>', 'utf8');
    writeFileSync(join(root, 'sc-models/kb/excluded/skip.scs'), 'x -> y;;\n', 'utf8');
    writeFileSync(join(root, 'sc-models/kb/excluded/nested/skip2.scs'), 'x -> z;;\n', 'utf8');
    writeFileSync(join(root, 'sc-models/extra/c.scs'), 'c -> d;;\n', 'utf8');
    writeFileSync(join(root, 'ignored-outside/nope.scs'), 'n -> m;;\n', 'utf8');
    writeFileSync(join(root, 'extra.path'), '# nested path file\nsc-models/extra\n', 'utf8');
    writeFileSync(join(root, 'excluded.path'), 'ignored-outside\n', 'utf8');
    writeFileSync(
      join(root, 'repo.path'),
      [
        '# root repo.path',
        'sc-models/kb',
        'extra.path',
        'excluded.path',
        '',
        '!sc-models/kb/excluded',
        '!excluded.path',
      ].join('\n'),
      'utf8',
    );

    const parsed = parseRepoPathFile(join(root, 'repo.path'));
    assert.equal(parsed.includes.length, 2);
    assert.equal(parsed.excludes.length, 2);

    const collected = collectCorpusFiles(root);
    assert.equal(collected.usedRepoPath, true);
    assert.deepEqual(
      collected.files.map((f) => f.relPath),
      ['sc-models/extra/c.scs', 'sc-models/kb/included/a.scs', 'sc-models/kb/included/diagram.gwf'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseBuilderBatchOutput handles single-line and multi-line warning-interrupted sc-builder output', () => {
  const esc = String.fromCharCode(0x1b);
  const sample = [
    `${esc}[34mBuild knowledge base from sources...${esc}[0m`,
    `${esc}[94m[1/4]: ${esc}[90m/kb-check/staged/c/a.scs - ${esc}[32mok${esc}[0m`,
    // Real sc-builder prints SC_LOG_WARNING between `<file> - ` and `\nok` / `\nfailed`:
    `${esc}[94m[2/4]: ${esc}[90m/kb-check/orig/c/warn_ok.scs - ${esc}[37m[12:34:56][Warning]: ${esc}[33mSpecified sc-type class \`sc_node_struct\` is deprecated${esc}[0m`,
    `${esc}[37m[12:34:56][Warning]: ${esc}[33mSecond warning line${esc}[0m`,
    `${esc}[32mok${esc}[0m`,
    `${esc}[94m[3/4]: ${esc}[90m/kb-check/staged/c/b.scs - ${esc}[31mfailed${esc}[0m`,
    `${esc}[31mExceptionParseError: line 4, 12 unexpected token${esc}[0m`,
    `${esc}[94m[4/4]: ${esc}[90m/kb-check/staged/c/warn_fail.scs - ${esc}[37m[12:34:57][Warning]: ${esc}[33mDeprecated connector${esc}[0m`,
    `${esc}[31mfailed${esc}[0m`,
    `${esc}[31mExceptionInvalidType: type conflict${esc}[0m`,
    `${esc}[32mClean state...${esc}[0m`,
  ].join('\n');

  const parsed = parseBuilderBatchOutput(sample);
  assert.deepEqual(parsed.okPaths, ['/kb-check/staged/c/a.scs', '/kb-check/orig/c/warn_ok.scs']);
  assert.equal(parsed.failed.length, 2);
  assert.equal(parsed.failed[0]?.filePath, '/kb-check/staged/c/b.scs');
  assert.match(parsed.failed[0]?.error ?? '', /ExceptionParseError: line 4, 12/);
  assert.equal(parsed.failed[1]?.filePath, '/kb-check/staged/c/warn_fail.scs');
  assert.match(parsed.failed[1]?.error ?? '', /ExceptionInvalidType: type conflict/);
});

test('evaluateKnownIssues allows listed upstream issues, blocks Studio regressions, and flags stale entries', () => {
  const knownIssues: Record<string, KnownIssueEntry> = {
    'ims.ostis.kb/broken_upstream.scs': {
      stage: 'builder-upstream',
      reason: 'Upstream file fails unmodified sc-builder',
    },
    'ims.ostis.kb/fixed_now.scs': {
      stage: 'builder-upstream',
      reason: 'Previously broken upstream',
    },
    'ims.ostis.kb/studio_bug.scs': {
      stage: 'builder-upstream',
      reason: 'Must never mask a genuine Studio regression',
    },
    'other-corpus/ignored.scs': {
      stage: 'builder-upstream',
      reason: 'Unscanned corpus must not be flagged stale',
    },
  };

  const failures: MetasystemFailure[] = [
    {
      key: 'ims.ostis.kb/broken_upstream.scs',
      corpusName: 'ims.ostis.kb',
      stage: 'builder',
      classification: 'upstream-broken',
      error: 'ExceptionParseError',
    },
    {
      key: 'ims.ostis.kb/studio_bug.scs',
      corpusName: 'ims.ostis.kb',
      stage: 'builder',
      classification: 'studio-regression',
      error: 'Original passed, Studio export failed',
    },
    {
      key: 'ims.ostis.kb/unlisted_upstream.scs',
      corpusName: 'ims.ostis.kb',
      stage: 'builder',
      classification: 'upstream-broken',
      error: 'Not in allowlist',
    },
  ];

  const evaluated = evaluateKnownIssues(failures, knownIssues, new Set(['ims.ostis.kb']));
  assert.deepEqual(
    evaluated.known.map((k) => k.key),
    ['ims.ostis.kb/broken_upstream.scs'],
  );
  assert.deepEqual(
    evaluated.unexpected.map((u) => u.key),
    ['ims.ostis.kb/studio_bug.scs', 'ims.ostis.kb/unlisted_upstream.scs'],
  );
  // Failing studio_bug.scs must NOT be reported as "now passing" in staleEntries!
  assert.deepEqual(evaluated.staleEntries, ['ims.ostis.kb/fixed_now.scs']);

  // When sc-builder was skipped (`builderRan: false`), builder-upstream entries must not be flagged stale.
  const skippedEval = evaluateKnownIssues([], knownIssues, new Set(['ims.ostis.kb']), { builderRan: false });
  assert.deepEqual(skippedEval.staleEntries, []);
});

test('check-metasystem.mjs end-to-end executes batched sc-builder, re-queues after mid-batch failure, verifies original, and writes GITHUB_STEP_SUMMARY', () => {
  const work = mkdtempSync(join(tmpdir(), 'ostis-metasystem-e2e-'));
  try {
    const corpusDir = join(work, 'corpus');
    const stageTmp = join(work, 'tmp');
    const summaryFile = join(work, 'summary.md');
    const knownPath = join(work, 'known.json');
    const mockBin = join(work, 'mock-sc-builder.mjs');

    mkdirSync(join(corpusDir, 'kb'), { recursive: true });
    writeFileSync(join(corpusDir, 'kb/01_ok.scs'), 'a -> b;;\n', 'utf8');
    writeFileSync(join(corpusDir, 'kb/ims.ostis.scs'), 'ims_root -> ims_child;;\n', 'utf8');
    writeFileSync(join(corpusDir, 'kb/02_upstream_broken.scs'), 'upstream_fail_marker -> b;;\n', 'utf8');
    writeFileSync(join(corpusDir, 'kb/03_batch_conflict.scs'), 'batch_conflict_marker -> b;;\n', 'utf8');
    writeFileSync(join(corpusDir, 'kb/04_ok_after.scs'), 'c -> d;;\n', 'utf8');
    writeFileSync(
      join(corpusDir, 'kb/05_legacy.gwf'),
      '<?xml version="1.0" encoding="utf-8"?><GWF version="2.0"><staticSector>' +
        '<node type="node/const/general_node" idtf="gwf_a" shapeColor="0" id="1" parent="0" x="0" y="0" haveBus="false">' +
        '<content type="0" mime_type="" content_visibility="true" file_name=""/></node>' +
        '<node type="node/const/general_node" idtf="gwf_b" shapeColor="0" id="2" parent="0" x="50" y="0" haveBus="false">' +
        '<content type="0" mime_type="" content_visibility="true" file_name=""/></node>' +
        '<arc type="arc/const/pos" idtf="" shapeColor="0" id="3" parent="0" id_b="1" id_e="2" b_x="0" b_y="0" e_x="50" e_y="0" dotBBalance="0" dotEBalance="0"><points/></arc>' +
        '</staticSector></GWF>\n',
      'utf8',
    );

    // Mock sc-builder matching Builder::BuildSources output format (`[k/N]: <path> - ok|failed`, breaking on first fail)
    // AND sc-machine's StringUtils::GetFileExtension (first dot in basename must be `scs` or `gwf`).
    writeFileSync(
      mockBin,
      `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

const idx = process.argv.indexOf('-i');
const pathFile = process.argv[idx + 1];
const baseDir = dirname(pathFile);
const entries = readFileSync(pathFile, 'utf8')
  .split(/\\r?\\n/)
  .map((l) => l.trim())
  .filter((l) => l.length > 0 && !l.startsWith('#'))
  .map((l) => resolve(baseDir, l));

for (const filePath of entries) {
  const name = basename(filePath);
  const firstDot = name.indexOf('.');
  const ext = firstDot >= 0 ? name.slice(firstDot + 1).toLowerCase() : '';
  if (ext !== 'scs' && ext !== 'gwf') {
    console.log(\`Sources path \\\`\${filePath}\\\` is invalid.\`);
    process.exit(1);
  }
}

for (let i = 0; i < entries.length; i++) {
  const filePath = entries[i];
  const content = readFileSync(filePath, 'utf8');
  // Match live sc-builder@0.10.2: reject legacy GWF type="node/const/general" (unlike node/const/general_node)
  if (filePath.endsWith('.gwf') && content.includes('type="node/const/general"')) {
    console.log(\`[\${i + 1}/\${entries.length}]: \${filePath} - failed\`);
    console.log("SCsNode::ConvertFromSCgElement: No matching sc.s-node type for sc.g-node 'node/const/general'");
    console.log('Clean state...');
    process.exit(1);
  }
  if (content.includes('crash_bisect_marker')) {
    // Simulate a hard crash without any per-file 'failed' line so check-metasystem must bisect the batch
    console.error('Segmentation fault (simulated)');
    process.exit(139);
  }
  if (content.includes('upstream_fail_marker')) {
    console.log(\`[\${i + 1}/\${entries.length}]: \${filePath} - failed\`);
    console.log('ExceptionParseError: simulated upstream failure');
    console.log('Clean state...');
    process.exit(1);
  }
  if (content.includes('batch_conflict_marker') && entries.length > 1) {
    console.log(\`[\${i + 1}/\${entries.length}]: \${filePath} - failed\`);
    console.log('ExceptionInvalidType: simulated cross-file batch conflict');
    console.log('Clean state...');
    process.exit(1);
  }
  if (content.includes('studio_regression_marker') && !filePath.includes('/orig/')) {
    console.log(\`[\${i + 1}/\${entries.length}]: \${filePath} - failed\`);
    console.log('ExceptionParseError: simulated Studio export regression');
    console.log('Clean state...');
    process.exit(1);
  }
  if (content.includes('studio_regression_marker') && filePath.includes('/orig/')) {
    // Simulate real sc-builder printing SC_LOG_WARNING between '- ' and '\\nok' on original upstream file!
    console.log(\`[\${i + 1}/\${entries.length}]: \${filePath} - [12:00:00][Warning]: Deprecated keynode\`);
    console.log('ok');
    continue;
  }
  console.log(\`[\${i + 1}/\${entries.length}]: \${filePath} - ok\`);
}
console.log('Clean state...');
process.exit(0);
`,
      'utf8',
    );
    chmodSync(mockBin, 0o755);

    writeFileSync(
      knownPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          knownIssues: {
            'demo/kb/02_upstream_broken.scs': {
              stage: 'builder-upstream',
              reason: 'Simulated upstream broken file',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 1. Happy path with allowlisted upstream defect + cross-file conflict + re-queued trailing file
    const passRes = spawnSync(
      process.execPath,
      [
        CHECK_METASYSTEM_SCRIPT,
        '--require-builder',
        '--batch-size',
        '10',
        '--known-issues',
        knownPath,
        '--tmp-dir',
        stageTmp,
        '--corpus',
        `demo=${corpusDir}`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SC_BUILDER_BIN: mockBin, GITHUB_STEP_SUMMARY: summaryFile },
      },
    );
    assert.equal(
      passRes.status,
      0,
      `Expected pass run to exit 0, got stderr=${passRes.stderr} stdout=${passRes.stdout}`,
    );
    const summaryText = readFileSync(summaryFile, 'utf8');
    assert.match(
      summaryText,
      /\| `demo` \| 6 \(5 \/ 1\) \| 6\/6 \(100\.0%\) \| 6\/6 \(100\.0%\) \| 5\/6 \(83\.3%\) \(1 batch conflict\) \| 1 \| 0 \|/,
    );
    assert.match(summaryText, /02_upstream_broken\.scs/);

    const used = new Set<string>();
    assert.equal(toStagedRelName('sc-models/metasystem.gwf', 'gwf', used), 'sc-models/metasystem__gwf.scs');
    assert.equal(toStagedRelName('sc-models/a.b.gwf', 'gwf', used), 'sc-models/a_b__gwf.scs');
    assert.equal(toStagedRelName('sc-models/a_b.gwf', 'gwf', used), 'sc-models/a_b__gwf_2.scs');
    assert.equal(toStagedRelName('sc-models/ims.ostis.scs', 'scs', used), 'sc-models/ims_ostis.scs');
    assert.equal(toStagedRelName('sc-models/ims_ostis.scs', 'scs', used), 'sc-models/ims_ostis_2.scs');
    assert.equal(toStagedRelName('ims.ostis.scs', 'scs', used), 'ims_ostis.scs');

    // 2. Genuine Studio regression (original compiles, staged fails) must fail even if allowlisted!
    //    Use a multi-dot `.scs` filename (`06.regression.scs`) to exercise multi-dot sanitization in BOTH
    //    `toStagedRelName` AND `classifyStandaloneFailure` (`orig/demo/kb/06_regression.scs`).
    writeFileSync(join(corpusDir, 'kb/06.regression.scs'), 'studio_regression_marker -> b;;\n', 'utf8');
    writeFileSync(
      knownPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          knownIssues: {
            'demo/kb/02_upstream_broken.scs': {
              stage: 'builder-upstream',
              reason: 'Simulated upstream broken file',
            },
            'demo/kb/06.regression.scs': {
              stage: 'builder-upstream',
              reason: 'Attempt to mask Studio regression',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const failRes = spawnSync(
      process.execPath,
      [
        CHECK_METASYSTEM_SCRIPT,
        '--require-builder',
        '--batch-size',
        '10',
        '--known-issues',
        knownPath,
        '--tmp-dir',
        stageTmp,
        '--corpus',
        `demo=${corpusDir}`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SC_BUILDER_BIN: mockBin },
      },
    );
    assert.equal(failRes.status, 1, 'Genuine Studio regression must fail with exit code 1');
    assert.match(failRes.stderr, /06\.regression\.scs.*studio-regression/);

    // 2b. Runner startup failure (exit=127) must fail fast with runner error rather than bisecting or masking
    const exit127Bin = join(work, 'exit127-builder.mjs');
    writeFileSync(
      exit127Bin,
      `#!${process.execPath}\nconsole.error('sc-builder: command not found');\nprocess.exit(127);\n`,
      'utf8',
    );
    chmodSync(exit127Bin, 0o755);
    const runnerFailRes = spawnSync(
      process.execPath,
      [
        CHECK_METASYSTEM_SCRIPT,
        '--require-builder',
        '--tmp-dir',
        join(work, 'runner-fail-tmp'),
        '--corpus',
        `demo=${corpusDir}`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SC_BUILDER_BIN: exit127Bin },
      },
    );
    assert.notEqual(runnerFailRes.status, 0);
    assert.match(runnerFailRes.stderr, /sc-builder runner failed to start \(exit=127\)/);

    // 3. CLI guardrails: reject duplicate corpus names and invalid --batch-size values with exit code 2
    const dupRes = spawnSync(
      process.execPath,
      [CHECK_METASYSTEM_SCRIPT, '--skip-builder', '--corpus', `demo=${corpusDir}`, '--corpus', `demo=${corpusDir}`],
      { encoding: 'utf8' },
    );
    assert.equal(dupRes.status, 2);
    assert.match(dupRes.stderr, /Duplicate corpus name/);

    const badBatchRes = spawnSync(
      process.execPath,
      [CHECK_METASYSTEM_SCRIPT, '--skip-builder', '--batch-size=10abc', '--corpus', `demo=${corpusDir}`],
      { encoding: 'utf8' },
    );
    assert.equal(badBatchRes.status, 2);
    assert.match(badBatchRes.stderr, /Invalid --batch-size/);

    // 4. Crash bisection: a silent crash in a multi-file batch isolates ONLY the crashing file while siblings pass
    const crashCorpus = join(work, 'crash-corpus');
    mkdirSync(join(crashCorpus, 'kb'), { recursive: true });
    writeFileSync(join(crashCorpus, 'kb/a_good.scs'), 'x -> y;;\n', 'utf8');
    writeFileSync(join(crashCorpus, 'kb/b_crash.scs'), 'crash_bisect_marker -> z;;\n', 'utf8');
    writeFileSync(join(crashCorpus, 'kb/c_good.scs'), 'p -> q;;\n', 'utf8');
    const crashKnownPath = join(work, 'crash-known.json');
    writeFileSync(
      crashKnownPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          knownIssues: {
            'crashdemo/kb/b_crash.scs': {
              stage: 'builder-upstream',
              reason: 'Simulated sc-builder crash isolated via bisection',
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const crashSummary = join(work, 'crash-summary.md');
    const crashRes = spawnSync(
      process.execPath,
      [
        CHECK_METASYSTEM_SCRIPT,
        '--require-builder',
        '--batch-size',
        '10',
        '--known-issues',
        crashKnownPath,
        '--tmp-dir',
        join(work, 'crash-tmp'),
        '--corpus',
        `crashdemo=${crashCorpus}`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SC_BUILDER_BIN: mockBin, GITHUB_STEP_SUMMARY: crashSummary },
      },
    );
    assert.equal(
      crashRes.status,
      0,
      `Expected crash bisection run to isolate b_crash.scs and pass siblings, stderr=${crashRes.stderr}`,
    );
    const crashSummaryText = readFileSync(crashSummary, 'utf8');
    assert.match(
      crashSummaryText,
      /\| `crashdemo` \| 3 \(3 \/ 0\) \| 3\/3 \(100\.0%\) \| 3\/3 \(100\.0%\) \| 2\/3 \(66\.7%\) \| 1 \| 0 \|/,
    );
    assert.match(crashSummaryText, /b_crash\.scs/);

    // 5. Mock parity with live sc-builder@0.10.2: direct GWF with `node/const/general` is rejected by mock-sc-builder
    const badGwfPath = join(work, 'bad_general.gwf');
    writeFileSync(
      badGwfPath,
      '<?xml version="1.0" encoding="utf-8"?><GWF version="2.0"><staticSector>' +
        '<node type="node/const/general" idtf="x" shapeColor="0" id="1" parent="0" x="0" y="0" haveBus="false"/>' +
        '</staticSector></GWF>\n',
      'utf8',
    );
    const badGwfList = join(work, 'bad_gwf.path');
    writeFileSync(badGwfList, 'bad_general.gwf\n', 'utf8');
    const directGwfRes = spawnSync(mockBin, ['-i', badGwfList], { encoding: 'utf8' });
    assert.equal(directGwfRes.status, 1);
    assert.match(directGwfRes.stdout, /No matching sc\.s-node type for sc\.g-node 'node\/const\/general'/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('collectCorpusFiles breaks cyclic .path includes without infinite recursion', () => {
  const root = mkdtempSync(join(tmpdir(), 'ostis-metasystem-cycle-'));
  try {
    mkdirSync(join(root, 'kb'), { recursive: true });
    writeFileSync(join(root, 'kb/only.scs'), 'a -> b;;\n', 'utf8');
    writeFileSync(join(root, 'repo.path'), 'a.path\nkb\n', 'utf8');
    writeFileSync(join(root, 'a.path'), 'b.path\n', 'utf8');
    writeFileSync(join(root, 'b.path'), 'a.path\nrepo.path\n', 'utf8');

    const collected = collectCorpusFiles(root);
    assert.equal(collected.usedRepoPath, true);
    assert.deepEqual(
      collected.files.map((f) => f.relPath),
      ['kb/only.scs'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
