#!/usr/bin/env node
/*
 * Heavy metasystem corpus compatibility gate (`npm run check:metasystem`):
 * 1. Walks one or more OSTIS KB repositories (`ostis-metasystem`, `ims.ostis.kb`, etc.)
 *    honoring `repo.path` includes, nested `.path` files, and `!`-exclusions.
 * 2. Runs `readScs -> writeScs -> readScs` (and `readGwf -> writeScs -> readScs`) across
 *    every `.scs` / `.gwf` file and stages exported `.scs` outputs under `.tmp/metasystem-check/`.
 * 3. Compiles all staged `.scs` files in batches with real `sc-builder` (Docker image from
 *    `standards/upstream.lock.json` or `SC_MACHINE_IMAGE` override, or native `SC_BUILDER_BIN`).
 * 4. Isolates any mid-batch failure standalone, verifies against the original upstream file
 *    to separate genuine upstream defects (tracked explicitly in `standards/metasystem-known-issues.json`)
 *    from Studio regressions, and appends a summary table to `$GITHUB_STEP_SUMMARY`.
 */

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = resolve(ROOT_DIR, 'standards/upstream.lock.json');
const DEFAULT_KNOWN_ISSUES_PATH = resolve(ROOT_DIR, 'standards/metasystem-known-issues.json');
const DEFAULT_TMP_ROOT = resolve(ROOT_DIR, '.tmp/metasystem-check');
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');

let tmpRoot = DEFAULT_TMP_ROOT;

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function readOptionValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    console.error(`Missing value for ${flagName}`);
    process.exit(2);
  }
  return value;
}

function parseStrictPositiveInt(raw, flagName) {
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid ${flagName}: ${raw}`);
    process.exit(2);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    console.error(`Invalid ${flagName}: ${raw}`);
    process.exit(2);
  }
  return value;
}

function pushCorpusSpec(corpora, raw) {
  if (!raw) {
    console.error('Empty value for --corpus');
    process.exit(2);
  }
  const eq = raw.indexOf('=');
  if (eq > 0) {
    const name = raw.slice(0, eq).trim();
    const dirRaw = raw.slice(eq + 1).trim();
    if (!name || !dirRaw) {
      console.error(`Invalid --corpus specification: ${raw}`);
      process.exit(2);
    }
    corpora.push({ name, dir: resolve(ROOT_DIR, dirRaw) });
  } else {
    const dir = resolve(ROOT_DIR, raw);
    corpora.push({ name: basename(dir), dir });
  }
}

function parseArgs(argv) {
  const corpora = [];
  let requireBuilder = process.env.CI === 'true';
  let skipBuilder = false;
  let verifyOriginal = true;
  let batchSize = 150;
  let knownIssuesPath = DEFAULT_KNOWN_ISSUES_PATH;
  let tmpDir = DEFAULT_TMP_ROOT;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--corpus') {
      pushCorpusSpec(corpora, readOptionValue(argv, i++, '--corpus'));
    } else if (arg?.startsWith('--corpus=')) {
      pushCorpusSpec(corpora, arg.slice('--corpus='.length));
    } else if (arg === '--dir') {
      const dir = resolve(ROOT_DIR, readOptionValue(argv, i++, '--dir'));
      corpora.push({ name: basename(dir), dir });
    } else if (arg?.startsWith('--dir=')) {
      const raw = arg.slice('--dir='.length);
      if (!raw) {
        console.error('Empty value for --dir');
        process.exit(2);
      }
      const dir = resolve(ROOT_DIR, raw);
      corpora.push({ name: basename(dir), dir });
    } else if (arg === '--require-builder') {
      requireBuilder = true;
    } else if (arg === '--skip-builder') {
      skipBuilder = true;
    } else if (arg === '--no-verify-original') {
      verifyOriginal = false;
    } else if (arg === '--batch-size') {
      batchSize = parseStrictPositiveInt(readOptionValue(argv, i++, '--batch-size'), '--batch-size');
    } else if (arg?.startsWith('--batch-size=')) {
      batchSize = parseStrictPositiveInt(arg.slice('--batch-size='.length), '--batch-size');
    } else if (arg === '--known-issues') {
      knownIssuesPath = resolve(ROOT_DIR, readOptionValue(argv, i++, '--known-issues'));
    } else if (arg?.startsWith('--known-issues=')) {
      const raw = arg.slice('--known-issues='.length);
      if (!raw) {
        console.error('Empty value for --known-issues');
        process.exit(2);
      }
      knownIssuesPath = resolve(ROOT_DIR, raw);
    } else if (arg === '--tmp-dir') {
      tmpDir = resolve(ROOT_DIR, readOptionValue(argv, i++, '--tmp-dir'));
    } else if (arg?.startsWith('--tmp-dir=')) {
      const raw = arg.slice('--tmp-dir='.length);
      if (!raw) {
        console.error('Empty value for --tmp-dir');
        process.exit(2);
      }
      tmpDir = resolve(ROOT_DIR, raw);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/check-metasystem.mjs [--corpus <name>=<dir>]... [--require-builder] [--skip-builder] [--batch-size <N>] [--known-issues <file>] [--no-verify-original]',
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  const seenCorpusNames = new Set();
  for (const c of corpora) {
    if (seenCorpusNames.has(c.name)) {
      console.error(`Duplicate corpus name "${c.name}"; pass unique --corpus <name>=<dir> names.`);
      process.exit(2);
    }
    seenCorpusNames.add(c.name);
  }

  if (corpora.length === 0) {
    const candidates = [
      {
        name: 'ostis-metasystem',
        dir: process.env.OSTIS_METASYSTEM_DIR || resolve(ROOT_DIR, '.tmp/metasystem-repos/ostis-metasystem'),
      },
      {
        name: 'ims.ostis.kb',
        dir: process.env.IMS_OSTIS_KB_DIR || resolve(ROOT_DIR, '.tmp/metasystem-repos/ims.ostis.kb'),
      },
    ];
    for (const c of candidates) {
      if (existsSync(c.dir)) corpora.push({ name: c.name, dir: resolve(c.dir) });
    }
  }

  return { corpora, requireBuilder, skipBuilder, verifyOriginal, batchSize, knownIssuesPath, tmpDir };
}

/**
 * Parses an OSTIS `repo.path` file (recursively resolving referenced `.path` files,
 * skipping blank lines / `#` comments, and collecting `!`-prefixed exclusions),
 * matching `ScRepoPathCollector::ParseRepoPath` in `sc-machine` 0.10.2.
 */
export function parseRepoPathFile(repoPathFile, visited = new Set()) {
  const absPath = resolve(repoPathFile);
  if (visited.has(absPath)) {
    return { includes: [], excludes: [] };
  }
  visited.add(absPath);

  const baseDir = dirname(absPath);
  const includes = new Set();
  const excludes = new Set();
  const includeTargets = [];

  for (const rawLine of readFileSync(absPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    if (line.startsWith('!')) {
      const target = resolve(baseDir, line.slice(1).trim());
      excludes.add(target);
      continue;
    }
    includeTargets.push(resolve(baseDir, line));
  }

  for (const target of includeTargets) {
    if (excludes.has(target)) continue;
    if (extname(target).toLowerCase() === '.path' && existsSync(target) && statSync(target).isFile()) {
      const nested = parseRepoPathFile(target, visited);
      for (const inc of nested.includes) includes.add(inc);
      for (const exc of nested.excludes) excludes.add(exc);
    } else {
      includes.add(target);
    }
  }

  for (const exc of excludes) {
    includes.delete(exc);
  }

  return { includes: [...includes], excludes: [...excludes] };
}

/** Collects all `.scs` and `.gwf` source files in a corpus, honoring root `repo.path` when present. */
export function collectCorpusFiles(corpusRoot) {
  const rootAbs = resolve(corpusRoot);
  const repoPathFile = resolve(rootAbs, 'repo.path');
  const { includes, excludes } = existsSync(repoPathFile)
    ? parseRepoPathFile(repoPathFile)
    : { includes: [rootAbs], excludes: [] };

  const normalizedExcludes = excludes.map((p) => resolve(p));
  const isExcluded = (absPath) =>
    normalizedExcludes.some(
      (exc) => absPath === exc || absPath.startsWith(`${exc}/`) || absPath.startsWith(`${exc}\\`),
    );

  const seen = new Set();
  const files = [];

  const walk = (absPath) => {
    const resolved = resolve(absPath);
    if (!existsSync(resolved) || isExcluded(resolved)) return;
    const st = statSync(resolved);
    if (st.isDirectory()) {
      for (const entry of readdirSync(resolved).sort((a, b) => a.localeCompare(b))) {
        if (entry === '.git') continue;
        walk(resolve(resolved, entry));
      }
      return;
    }
    if (!st.isFile()) return;
    const ext = extname(resolved).toLowerCase();
    if (ext !== '.scs' && ext !== '.gwf') return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    files.push({
      absPath: resolved,
      relPath: toPosix(relative(rootAbs, resolved)),
      ext: ext.slice(1),
    });
  };

  for (const inc of includes) {
    walk(inc);
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, includes, excludes: normalizedExcludes, usedRepoPath: existsSync(repoPathFile) };
}

/**
 * Parses `sc-builder` console output into per-file pass/fail results.
 * `Builder::BuildSources` prints `[k/N]: <path> - ` before calling `ProcessFile()`, then `ok` or `failed`.
 * When `ProcessFile()` logs `SC_LOG_WARNING` lines (e.g. deprecated 0.6 keynodes/connectors), those lines
 * appear between `- ` and the standalone `ok`/`failed` line; both single-line and multi-line forms are parsed.
 */
export function parseBuilderBatchOutput(rawOutput) {
  const clean = stripAnsi(rawOutput);
  const okPaths = [];
  const failed = [];
  const lines = clean.split(/\r?\n/);
  const singleLineRe = /^\[\d+\/\d+\]:\s*(.+?)\s+-\s+(ok|failed)\s*$/i;
  const startLineRe = /^\[\d+\/\d+\]:\s*(.+?)\s+-\s*(.*)$/;
  const progressOrBoundaryRe = /^(?:\[\d+\/\d+\]:|Clean state\.\.\.)/i;

  const collectFailureErrors = (fromIndex) => {
    const errorLines = [];
    let endIndex = fromIndex;
    for (let j = fromIndex; j < lines.length; j++) {
      const next = lines[j] ?? '';
      if (progressOrBoundaryRe.test(next.trim())) break;
      if (next.trim().length > 0) errorLines.push(next.trim());
      endIndex = j + 1;
    }
    return { error: errorLines.join(' | ') || 'sc-builder reported failed', nextIndex: endIndex };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const single = line.match(singleLineRe);
    if (single) {
      const filePath = single[1].trim();
      if (single[2].toLowerCase() === 'ok') {
        okPaths.push(filePath);
      } else {
        const { error, nextIndex } = collectFailureErrors(i + 1);
        failed.push({ filePath, error });
        if (nextIndex > i + 1) i = nextIndex - 1;
      }
      continue;
    }

    const start = line.match(startLineRe);
    if (!start) continue;
    const filePath = start[1].trim();
    for (let j = i + 1; j < lines.length; j++) {
      const trimmed = (lines[j] ?? '').trim();
      if (progressOrBoundaryRe.test(trimmed)) {
        i = j - 1;
        break;
      }
      const lower = trimmed.toLowerCase();
      if (lower === 'ok') {
        okPaths.push(filePath);
        i = j;
        break;
      }
      if (lower === 'failed') {
        const { error, nextIndex } = collectFailureErrors(j + 1);
        failed.push({ filePath, error });
        i = nextIndex > j + 1 ? nextIndex - 1 : j;
        break;
      }
    }
  }

  return { okPaths, failed };
}

/**
 * Classifies codec and builder failures against `standards/metasystem-known-issues.json`.
 * Never masks a `studio-regression` (where the original upstream file compiled cleanly),
 * never flags a failing file as "now passing", and skips `builder-upstream` staleness checks
 * when `sc-builder` did not run (`options.builderRan === false`).
 */
export function evaluateKnownIssues(failures, knownIssuesMap, scannedCorpora, options = {}) {
  const builderRan = options.builderRan ?? true;
  const known = [];
  const unexpected = [];
  const failedKeys = new Set();

  for (const f of failures) {
    failedKeys.add(f.key);
    const entry = Object.hasOwn(knownIssuesMap, f.key) ? knownIssuesMap[f.key] : undefined;
    const canAllow =
      entry !== undefined &&
      f.classification !== 'studio-regression' &&
      (entry.stage === f.stage || (entry.stage === 'builder-upstream' && f.classification === 'upstream-broken'));

    if (canAllow) {
      known.push({ ...f, knownReason: entry.reason });
    } else {
      unexpected.push(f);
    }
  }

  const staleEntries = [];
  for (const [key, entry] of Object.entries(knownIssuesMap)) {
    const corpusName = key.split('/')[0];
    if (!scannedCorpora.has(corpusName)) continue;
    if (!builderRan && entry?.stage === 'builder-upstream') continue;
    if (!failedKeys.has(key)) {
      staleEntries.push(key);
    }
  }

  return { known, unexpected, staleEntries };
}

function runCommand(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
}

function detectBuilderRunner(scMachineImage) {
  const envBin = process.env.SC_BUILDER_BIN;
  if (envBin) return { mode: 'native', bin: envBin };
  const dockerCheck = runCommand('docker', ['info'], { stdio: 'ignore' });
  if (dockerCheck.status === 0) return { mode: 'docker', image: scMachineImage };
  return null;
}

function buildIniText(storageDir) {
  return [
    '[sc-memory]',
    'max_loaded_segments = 1000',
    `storage = ${storageDir}`,
    'log_type = Console',
    'log_level = Warning',
    'init_memory_generated_upload = false',
    '',
    '[sc-builder]',
    `output = ${storageDir}`,
    '',
  ].join('\n');
}

function runScBuilderOnPathFile(runner, pathFileRelToTmp) {
  if (runner.mode === 'native') {
    const iniPath = resolve(tmpRoot, 'sc-builder-native.ini');
    const outDir = resolve(tmpRoot, 'kb-bin');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(iniPath, buildIniText(outDir), 'utf8');
    return runCommand(runner.bin, ['--clear', '-c', iniPath, '-i', resolve(tmpRoot, pathFileRelToTmp), '-o', outDir]);
  }

  const iniPath = resolve(tmpRoot, 'sc-builder-docker.ini');
  mkdirSync(resolve(tmpRoot, 'kb-bin'), { recursive: true });
  writeFileSync(iniPath, buildIniText('/kb-check/kb-bin'), 'utf8');

  return runCommand('docker', [
    'run',
    '--rm',
    '--platform',
    'linux/amd64',
    '-v',
    `${tmpRoot}:/kb-check`,
    '--entrypoint',
    '/sc-machine/build/Release/bin/sc-builder',
    runner.image,
    '--clear',
    '-c',
    '/kb-check/sc-builder-docker.ini',
    '-i',
    `/kb-check/${pathFileRelToTmp}`,
    '-o',
    '/kb-check/kb-bin',
  ]);
}

function runSingleBuilderCheck(runner, relPathUnderTmp, tag) {
  const batchFile = `batch_single_${tag}.path`;
  writeFileSync(resolve(tmpRoot, batchFile), `${toPosix(relPathUnderTmp)}\n`, 'utf8');
  const res = runScBuilderOnPathFile(runner, batchFile);
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const parsed = parseBuilderBatchOutput(combined);
  const ok = res.status === 0 && parsed.okPaths.length === 1 && parsed.failed.length === 0;
  const error = parsed.failed[0]?.error || stripAnsi(combined).trim().slice(-400) || `exit=${res.status}`;
  return { ok, error };
}

function classifyStandaloneFailure(runner, item, verifyOriginal, tag) {
  if (!verifyOriginal) return 'studio-regression';
  const origBase = basename(item.relPath);
  const origExt = item.ext ?? (origBase.toLowerCase().endsWith('.gwf') ? 'gwf' : 'scs');
  const origStem = origBase.replace(/\.(scs|gwf)$/i, '').replaceAll('.', '_');
  const origDir = dirname(item.relPath);
  const safeOrigRel = origDir === '.' ? `${origStem}.${origExt}` : toPosix(`${origDir}/${origStem}.${origExt}`);
  const origRel = `orig/${item.corpusName}/${safeOrigRel}`;
  const origAbs = resolve(tmpRoot, origRel);
  mkdirSync(dirname(origAbs), { recursive: true });
  copyFileSync(item.absPath, origAbs);
  const origCheck = runSingleBuilderCheck(runner, origRel, tag);
  return origCheck.ok ? 'studio-regression' : 'upstream-broken';
}

function compileStagedBatchQueue(runner, stagedItems, batchSize, verifyOriginal) {
  const queue = [];
  for (let i = 0; i < stagedItems.length; i += batchSize) {
    queue.push(stagedItems.slice(i, i + batchSize));
  }

  let batchSeq = 0;
  let singleSeq = 0;
  let passedCount = 0;
  let batchConflictCount = 0;
  const builderFailures = [];

  while (queue.length > 0) {
    const batch = queue.shift();
    batchSeq++;
    const batchFile = `batch_${String(batchSeq).padStart(4, '0')}.path`;
    writeFileSync(resolve(tmpRoot, batchFile), `${batch.map((item) => item.stagedRelToTmp).join('\n')}\n`, 'utf8');

    const res = runScBuilderOnPathFile(runner, batchFile);
    if (res.error) {
      throw new Error(`Failed to execute sc-builder runner: ${res.error.message}`);
    }
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const { okPaths, failed } = parseBuilderBatchOutput(combined);

    if (
      okPaths.length === 0 &&
      failed.length === 0 &&
      (res.status === 125 || res.status === 126 || res.status === 127)
    ) {
      throw new Error(
        `sc-builder runner failed to start (exit=${res.status}): ${stripAnsi(combined).trim().slice(-400)}`,
      );
    }

    const byContainerSuffix = new Map(batch.map((item) => [item.stagedRelToTmp, item]));
    const resolveItem = (loggedPath) => {
      const norm = toPosix(loggedPath);
      const marker = '/kb-check/';
      const idx = norm.indexOf(marker);
      const rel = idx >= 0 ? norm.slice(idx + marker.length) : toPosix(relative(tmpRoot, loggedPath));
      return byContainerSuffix.get(rel);
    };

    const resolvedOk = new Set();
    for (const okPath of okPaths) {
      const item = resolveItem(okPath);
      if (item) resolvedOk.add(item.key);
    }
    passedCount += resolvedOk.size;

    const resolvedFailed = new Map();
    for (const f of failed) {
      const item = resolveItem(f.filePath);
      if (item) resolvedFailed.set(item.key, f.error);
    }

    if (res.status === 0 && resolvedOk.size === batch.length && resolvedFailed.size === 0) {
      continue;
    }

    if (resolvedFailed.size > 0) {
      const remaining = [];
      for (const item of batch) {
        if (resolvedOk.has(item.key)) continue;
        const failErr = resolvedFailed.get(item.key);
        if (failErr !== undefined) {
          // Verify standalone to distinguish cross-file KB conflict from standalone error.
          const standalone =
            batch.length === 1
              ? { ok: false, error: failErr }
              : runSingleBuilderCheck(runner, item.stagedRelToTmp, `iso_${++singleSeq}`);
          if (standalone.ok) {
            batchConflictCount++;
            passedCount++;
            console.warn(`  NOTE [${item.key}] passed standalone sc-builder (cross-file batch conflict: ${failErr})`);
            continue;
          }

          builderFailures.push({
            key: item.key,
            corpusName: item.corpusName,
            stage: 'builder',
            classification: classifyStandaloneFailure(runner, item, verifyOriginal, `orig_${++singleSeq}`),
            error: standalone.error,
          });
        } else {
          remaining.push(item);
        }
      }
      if (remaining.length > 0) queue.unshift(remaining);
      continue;
    }

    // No explicit per-file failure line (e.g. crash or startup failure): bisect until isolated.
    const unconfirmed = batch.filter((item) => !resolvedOk.has(item.key));
    if (unconfirmed.length <= 1) {
      const item = unconfirmed[0];
      if (item) {
        builderFailures.push({
          key: item.key,
          corpusName: item.corpusName,
          stage: 'builder',
          classification: classifyStandaloneFailure(runner, item, verifyOriginal, `orig_crash_${++singleSeq}`),
          error: stripAnsi(combined).trim().slice(-400) || `sc-builder exited with ${res.status}`,
        });
      }
    } else {
      const mid = Math.ceil(unconfirmed.length / 2);
      queue.unshift(unconfirmed.slice(mid));
      queue.unshift(unconfirmed.slice(0, mid));
    }
  }

  return { passedCount, batchConflictCount, builderFailures, batchCount: batchSeq };
}

function pct(ok, total) {
  if (total === 0) return '100.0%';
  return `${((ok / total) * 100).toFixed(1)}%`;
}

function writeStepSummary(corpusStats, evaluated, scMachineImage, builderSkippedReason) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    `### OSTIS Metasystem Corpus Compatibility (\`${scMachineImage}\`)`,
    '',
    '| Corpus | Files (`.scs` / `.gwf`) | Parse & Export | Re-import | `sc-builder` | Known Upstream Issues | Unexpected Failures |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const s of corpusStats) {
    const builderCell = builderSkippedReason
      ? 'Skipped locally'
      : `${s.builderPass}/${s.stagedCount} (${pct(s.builderPass, s.stagedCount)})${
          s.batchConflicts > 0 ? ` (${s.batchConflicts} batch conflict${s.batchConflicts === 1 ? '' : 's'})` : ''
        }`;
    lines.push(
      `| \`${s.name}\` | ${s.total} (${s.scsCount} / ${s.gwfCount}) | ${s.exportOk}/${s.total} (${pct(s.exportOk, s.total)}) | ${s.reimportOk}/${s.exportOk} (${pct(s.reimportOk, s.exportOk)}) | ${builderCell} | ${s.knownCount} | ${s.unexpectedCount} |`,
    );
  }

  if (builderSkippedReason) {
    lines.push('', `> Note: ${builderSkippedReason}`);
  }
  if (evaluated.known.length > 0) {
    lines.push('', '<details><summary>Known upstream issues (allowlisted)</summary>', '');
    for (const k of evaluated.known) {
      lines.push(`- \`${k.key}\` (${k.stage}): ${k.knownReason}`);
    }
    lines.push('', '</details>');
  }
  if (evaluated.unexpected.length > 0) {
    lines.push('', '#### Unexpected failures', '');
    for (const u of evaluated.unexpected.slice(0, 30)) {
      lines.push(`- \`${u.key}\` [${u.stage} / ${u.classification}]: ${u.error}`);
    }
  }
  if (evaluated.staleEntries.length > 0) {
    lines.push(
      '',
      `> Notice: ${evaluated.staleEntries.length} stale allowlist entry(ies) now pass: ${evaluated.staleEntries.join(', ')}`,
    );
  }

  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

/**
 * Computes a collision-free staged `.scs` relative path compatible with `sc-machine`'s
 * `StringUtils::GetFileExtension` (which slices from the *first* `.` in the filename,
 * rejecting double extensions like `foo.gwf.scs`).
 */
export function toStagedRelName(relPath, ext, usedRelNames = new Set()) {
  const dir = dirname(relPath);
  const rawName = basename(relPath);
  let candidate;
  if (ext === 'gwf') {
    const stem = rawName.replace(/\.gwf$/i, '').replaceAll('.', '_');
    const fileName = `${stem}__gwf.scs`;
    candidate = dir === '.' ? fileName : toPosix(`${dir}/${fileName}`);
  } else {
    const stem = rawName.replace(/\.scs$/i, '').replaceAll('.', '_');
    const fileName = `${stem}.scs`;
    candidate = dir === '.' ? fileName : toPosix(`${dir}/${fileName}`);
  }

  if (!usedRelNames.has(candidate)) {
    usedRelNames.add(candidate);
    return candidate;
  }

  const candDir = dirname(candidate);
  const stem = basename(candidate).replace(/\.scs$/i, '');
  let idx = 2;
  for (;;) {
    const fileName = `${stem}_${idx}.scs`;
    const next = candDir === '.' ? fileName : toPosix(`${candDir}/${fileName}`);
    if (!usedRelNames.has(next)) {
      usedRelNames.add(next);
      return next;
    }
    idx++;
  }
}

function main() {
  const { corpora, requireBuilder, skipBuilder, verifyOriginal, batchSize, knownIssuesPath, tmpDir } = parseArgs(
    process.argv.slice(2),
  );

  if (corpora.length === 0) {
    console.error(
      'No metasystem corpus directory found. Pass --corpus <name>=<dir> (e.g. --corpus ostis-metasystem=.tmp/metasystem-repos/ostis-metasystem).',
    );
    process.exit(2);
  }

  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const scMachineImage = process.env.SC_MACHINE_IMAGE || lock.scMachineImage;
  const knownIssuesFile = existsSync(knownIssuesPath)
    ? JSON.parse(readFileSync(knownIssuesPath, 'utf8'))
    : { schemaVersion: 1, knownIssues: {} };
  const knownIssuesMap = knownIssuesFile.knownIssues ?? {};

  tmpRoot = tmpDir;
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });

  const allFailures = [];
  const allStaged = [];
  const corpusStats = [];
  const scannedCorpora = new Set();

  for (const corpus of corpora) {
    if (!existsSync(corpus.dir)) {
      console.error(`Corpus directory does not exist: ${corpus.dir}`);
      process.exit(2);
    }
    scannedCorpora.add(corpus.name);
    const collected = collectCorpusFiles(corpus.dir);
    console.log(
      `Scanning corpus "${corpus.name}": ${collected.files.length} files (repo.path=${collected.usedRepoPath ? 'yes' : 'no'}, excludes=${collected.excludes.length})`,
    );

    const stat = {
      name: corpus.name,
      total: collected.files.length,
      scsCount: 0,
      gwfCount: 0,
      exportOk: 0,
      reimportOk: 0,
      readWarnFiles: 0,
      writeWarnFiles: 0,
      stagedCount: 0,
      builderPass: 0,
      batchConflicts: 0,
      knownCount: 0,
      unexpectedCount: 0,
    };

    const usedStagedRelNames = new Set();

    for (const file of collected.files) {
      if (file.ext === 'scs') stat.scsCount++;
      else stat.gwfCount++;
      const key = `${corpus.name}/${file.relPath}`;

      let exportedText;
      try {
        const readRes =
          file.ext === 'gwf'
            ? readGwf(new Uint8Array(readFileSync(file.absPath)))
            : readScs(readFileSync(file.absPath, 'utf8'));
        if (readRes.warnings.length > 0) stat.readWarnFiles++;
        const written = writeScs(readRes.document);
        if (written.warnings.length > 0) stat.writeWarnFiles++;
        exportedText = written.text;
        stat.exportOk++;
      } catch (err) {
        allFailures.push({
          key,
          corpusName: corpus.name,
          stage: 'parse',
          classification: 'parse-error',
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      try {
        readScs(exportedText);
        stat.reimportOk++;
      } catch (err) {
        allFailures.push({
          key,
          corpusName: corpus.name,
          stage: 'reimport',
          classification: 'studio-regression',
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const stagedRelName = toStagedRelName(file.relPath, file.ext, usedStagedRelNames);
      const stagedRelToTmp = toPosix(`staged/${corpus.name}/${stagedRelName}`);
      const stagedAbs = resolve(tmpRoot, stagedRelToTmp);
      mkdirSync(dirname(stagedAbs), { recursive: true });
      writeFileSync(stagedAbs, exportedText, 'utf8');
      stat.stagedCount++;
      allStaged.push({
        key,
        corpusName: corpus.name,
        relPath: file.relPath,
        ext: file.ext,
        absPath: file.absPath,
        stagedRelToTmp,
      });
    }

    corpusStats.push(stat);
    console.log(
      `  Codec [${corpus.name}]: export=${stat.exportOk}/${stat.total}, reimport=${stat.reimportOk}/${stat.exportOk}, readWarns=${stat.readWarnFiles}, writeWarns=${stat.writeWarnFiles}`,
    );
  }

  let builderSkippedReason = null;
  if (skipBuilder) {
    builderSkippedReason = 'Skipped sc-builder compilation (--skip-builder).';
    console.log(builderSkippedReason);
  } else {
    const runner = detectBuilderRunner(scMachineImage);
    if (runner === null) {
      builderSkippedReason = `Docker daemon is not running and SC_BUILDER_BIN is unset; skipped live \`${scMachineImage}\` sc-builder compilation.`;
      if (requireBuilder) {
        console.error(`ERROR: ${builderSkippedReason}`);
        process.exit(1);
      }
      console.warn(`WARNING: ${builderSkippedReason}`);
    } else {
      console.log(
        `Compiling ${allStaged.length} staged SCs files with real sc-builder (${runner.mode === 'native' ? runner.bin : runner.image}, batchSize=${batchSize}) ...`,
      );
      const byCorpus = new Map(corpusStats.map((s) => [s.name, s]));
      for (const corpus of corpusStats) {
        const items = allStaged.filter((item) => item.corpusName === corpus.name);
        if (items.length === 0) continue;
        const res = compileStagedBatchQueue(runner, items, batchSize, verifyOriginal);
        const corpusStat = byCorpus.get(corpus.name);
        corpusStat.builderPass = res.passedCount;
        corpusStat.batchConflicts = res.batchConflictCount;
        allFailures.push(...res.builderFailures);
        console.log(
          `  Builder [${corpus.name}]: pass=${res.passedCount}/${items.length} (${pct(res.passedCount, items.length)}), batches=${res.batchCount}, standaloneFailures=${res.builderFailures.length}, batchConflicts=${res.batchConflictCount}`,
        );
      }
    }
  }

  const evaluated = evaluateKnownIssues(allFailures, knownIssuesMap, scannedCorpora, {
    builderRan: builderSkippedReason === null,
  });
  const statsByName = new Map(corpusStats.map((s) => [s.name, s]));
  for (const k of evaluated.known) {
    const s = statsByName.get(k.corpusName);
    if (s) s.knownCount++;
  }
  for (const u of evaluated.unexpected) {
    const s = statsByName.get(u.corpusName);
    if (s) s.unexpectedCount++;
  }

  writeStepSummary(corpusStats, evaluated, scMachineImage, builderSkippedReason);

  if (evaluated.staleEntries.length > 0) {
    console.warn(`Notice: stale entries in knownIssues allowlist now pass: ${evaluated.staleEntries.join(', ')}`);
  }

  if (evaluated.unexpected.length > 0) {
    console.error(`Metasystem compatibility gate failed with ${evaluated.unexpected.length} unexpected failure(s):`);
    for (const u of evaluated.unexpected.slice(0, 30)) {
      console.error(`  FAIL [${u.key}] (${u.stage} / ${u.classification}): ${u.error}`);
    }
    process.exit(1);
  }

  console.log(
    `Metasystem compatibility gate passed (known upstream issues: ${evaluated.known.length}, unexpected failures: 0).`,
  );
}

const isMainModule = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  main();
}
