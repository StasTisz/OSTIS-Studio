#!/usr/bin/env node
/*
 * Unified upstream compatibility gate (`npm run check:upstream`):
 * 1. Runs `npm run check` (typecheck core/tests/app, eslint, prettier, all unit + golden tests).
 * 2. Exports built-in studio samples, legacy GWF samples, and optional external KB files
 *    through our serializer into `.tmp/upstream-check/`.
 * 3. Compiles each generated `.scs` file using real `sc-builder` (image from
 *    `standards/upstream.lock.json` or `SC_MACHINE_IMAGE` override via Docker,
 *    or `SC_BUILDER_BIN` on Linux) and verifies zero `ExceptionParseError`s.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractScsCodeBlocks, parseSpecMarkdown } from '../src/app/specMarkdown.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { SCS_ACTIVE_CONNECTOR_TABLE } from '../src/serialization/scs/connectorTable.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { writeScs } from '../src/serialization/scs/write.ts';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = resolve(ROOT_DIR, 'standards/upstream.lock.json');
const TMP_ROOT = resolve(ROOT_DIR, '.tmp/upstream-check');

export function parseArgs(argv) {
  let requireBuilder = process.env.CI === 'true';
  let externalKbDir = process.env.OSTIS_EXAMPLE_APP_DIR ?? null;
  let skipCheck = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-builder') {
      requireBuilder = true;
    } else if (arg === '--skip-check') {
      skipCheck = true;
    } else if (arg === '--external-kb' && argv[i + 1]) {
      externalKbDir = argv[++i];
    } else if (arg?.startsWith('--external-kb=')) {
      externalKbDir = arg.slice('--external-kb='.length);
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { requireBuilder, externalKbDir, skipCheck, help };
}

function runCommand(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

export function findSourceLocViolations(maxLines = 500, rootDir = ROOT_DIR) {
  const srcRoot = resolve(rootDir, 'src');
  const violations = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        const text = readFileSync(abs, 'utf8');
        const lines = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
        if (lines > maxLines) {
          violations.push({ file: relative(rootDir, abs).replaceAll('\\', '/'), lines });
        }
      }
    }
  };
  walk(srcRoot);
  return violations;
}

export function enforceMaxSourceLoc(maxLines = 500, rootDir = ROOT_DIR) {
  const violations = findSourceLocViolations(maxLines, rootDir);
  if (violations.length > 0) {
    const details = violations.map((v) => `  ${v.file}: ${v.lines} LOC`).join('\n');
    throw new Error(`Source file size gate failed (limit ${maxLines} LOC):\n${details}`);
  }
}

function countSyntheticConnectorPairs(document) {
  const pairTypes = new Set();
  let count = 0;
  for (const el of document.elements.values()) {
    if (el.kind !== 'pair') continue;
    const beg = document.elements.get(el.beginId);
    const end = document.elements.get(el.endId);
    const isForward =
      beg?.kind === 'node' &&
      end?.kind === 'node' &&
      beg.systemIdtf.startsWith('c_src_') &&
      end.systemIdtf.startsWith('c_dst_');
    const isReverse =
      beg?.kind === 'node' &&
      end?.kind === 'node' &&
      beg.systemIdtf.startsWith('c_dst_') &&
      end.systemIdtf.startsWith('c_src_');
    if (isForward || isReverse) {
      count++;
      pairTypes.add(el.scType);
    }
  }
  return { count, distinctTypes: pairTypes.size };
}

export function buildAll105ConnectorsFixture() {
  const connectors = Object.keys(SCS_ACTIVE_CONNECTOR_TABLE);
  const lines = [
    'sc_node -> type_node; type_url_host; contour_a; contour_b;;',
    'sc_node_tuple -> type_tuple; _var_tuple;;',
    'sc_node_structure -> type_struct; sub_contour;;',
    'sc_node_role_relation -> rrel_role; _rrel_var;;',
    'sc_node_non_role_relation -> nrel_non_role; nrel_main_idtf; _nrel_var;;',
    'sc_node_class -> type_class; lang_ru; lang_en; _var_class;;',
    'sc_node_superclass -> type_super; _var_super;;',
    'sc_link -> [Text sc-link content];;',
    'sc_link_class -> [Class sc-link pattern];;',
    'type_url_host -> "https://ostis.net";;',
    'type_class => nrel_main_idtf: [Класс] (* <- lang_ru;; *); => nrel_main_idtf: [Class] (* <- lang_en;; *);;',
    'sub_contour = [* contour_a -> contour_b;; *];;',
  ];
  const nodeDecls = [];
  const triples = [];
  for (let i = 0; i < connectors.length; i++) {
    const a = `c_src_${i}`;
    const b = `c_dst_${i}`;
    nodeDecls.push(a, b);
    triples.push(`${a} ${connectors[i]} ${b};;`);
  }
  lines.push(`sc_node -> ${nodeDecls.join('; ')};;`);
  lines.push(...triples);
  const source = `${lines.join('\n')}\n`;
  const { document, warnings: readWarnings } = readScs(source);
  const readStats = countSyntheticConnectorPairs(document);
  if (readStats.count !== connectors.length) {
    throw new Error(
      `buildAll105ConnectorsFixture readScs lost connector pairs: expected ${connectors.length}, got ${readStats.count}`,
    );
  }
  const exported = writeScs(document);
  const reimported = readScs(exported.text);
  const reimportStats = countSyntheticConnectorPairs(reimported.document);
  if (reimportStats.count !== connectors.length) {
    throw new Error(
      `buildAll105ConnectorsFixture writeScs->readScs lost connector pairs: expected ${connectors.length}, got ${reimportStats.count}`,
    );
  }
  return {
    id: 'stress-all-105-connectors',
    group: 'stress-010',
    source: `synthetic ${connectors.length} active connectors`,
    scsText: exported.text,
    warnings: [...readWarnings, ...exported.warnings, ...reimported.warnings],
    strictZeroWarnings: true,
    connectorPairCount: reimportStats.count,
    distinctConnectorTypes: reimportStats.distinctTypes,
  };
}

function collectExtraGateExports() {
  const cases = [buildAll105ConnectorsFixture()];

  // Group D: export legacy GWF samples with `mapStandardKeynodes: true`.
  for (const name of ['kr_variant_100.gwf', 'infosec_structural_specification.gwf']) {
    const abs = resolve(ROOT_DIR, 'src/app/samples', name);
    const { document, warnings } = readGwf(new Uint8Array(readFileSync(abs)));
    const exported = writeScs(document, { mapStandardKeynodes: true });
    cases.push({
      id: `keynodes-${name.replace(/\.gwf$/, '')}`,
      group: 'map-standard-keynodes',
      source: `src/app/samples/${name} (mapStandardKeynodes: true)`,
      scsText: exported.text,
      warnings: [...warnings, ...exported.warnings],
      strictZeroWarnings: true,
    });
  }

  // Group E: compile every valid ```scs block from `docs/ostis-0.10-spec.md`.
  const specPath = resolve(ROOT_DIR, 'docs/ostis-0.10-spec.md');
  const specBlocks = extractScsCodeBlocks(parseSpecMarkdown(readFileSync(specPath, 'utf8'))).filter((b) => !b.invalid);
  for (let i = 0; i < specBlocks.length; i++) {
    const { document, warnings } = readScs(specBlocks[i].code);
    const exported = writeScs(document);
    cases.push({
      id: `spec-doc-${i + 1}`,
      group: 'spec-docs',
      source: `docs/ostis-0.10-spec.md (block ${i + 1})`,
      scsText: exported.text,
      warnings: [...warnings, ...exported.warnings],
      strictZeroWarnings: true,
    });
  }

  // Group F: export legacy GWF samples with `@ostis-studio-layout:v1` embedded comments.
  for (const name of ['kr_variant_100.gwf', 'infosec_structural_specification.gwf']) {
    const abs = resolve(ROOT_DIR, 'src/app/samples', name);
    const { document, warnings } = readGwf(new Uint8Array(readFileSync(abs)));
    const exported = writeScs(document, { includeLayout: true });
    cases.push({
      id: `layout-${name.replace(/\.gwf$/, '')}`,
      group: 'scs-layout-v1',
      source: `src/app/samples/${name} (includeLayout: true)`,
      scsText: exported.text,
      warnings: [...warnings, ...exported.warnings],
      strictZeroWarnings: true,
    });
  }

  return cases;
}

function collectFixtureExports() {
  const cases = [];

  const appSamplesDir = resolve(ROOT_DIR, 'src/app/samples');
  for (const name of readdirSync(appSamplesDir).sort()) {
    const fullPath = resolve(appSamplesDir, name);
    if (name.endsWith('.gwf')) {
      const { document, warnings } = readGwf(new Uint8Array(readFileSync(fullPath)));
      const exported = writeScs(document);
      cases.push({
        id: `sample-${name.replace(/\.[^.]+$/, '')}`,
        group: 'app-samples',
        source: `src/app/samples/${name}`,
        scsText: exported.text,
        warnings: [...warnings, ...exported.warnings],
        strictZeroWarnings: true,
      });
    } else if (name.endsWith('.scs') && !name.endsWith('_syntax_error.scs')) {
      const { document, warnings } = readScs(readFileSync(fullPath, 'utf8'));
      const exported = writeScs(document);
      cases.push({
        id: `sample-${name.replace(/\.[^.]+$/, '')}`,
        group: 'app-samples',
        source: `src/app/samples/${name}`,
        scsText: exported.text,
        warnings: [...warnings, ...exported.warnings],
        strictZeroWarnings: true,
      });
    }
  }

  const gwfSamplesDir = resolve(ROOT_DIR, 'standards/gwf-samples');
  for (const name of readdirSync(gwfSamplesDir).sort()) {
    if (!name.endsWith('.gwf')) continue;
    const fullPath = resolve(gwfSamplesDir, name);
    const { document, warnings } = readGwf(new Uint8Array(readFileSync(fullPath)));
    const exported = writeScs(document);
    cases.push({
      id: `legacy-${name.replace(/\.[^.]+$/, '')}`,
      group: 'legacy-gwf',
      source: `standards/gwf-samples/${name}`,
      scsText: exported.text,
      warnings: [...warnings, ...exported.warnings],
      strictZeroWarnings: false,
    });
  }

  const metasystemSamplesDir = resolve(ROOT_DIR, 'standards/metasystem-samples');
  if (existsSync(metasystemSamplesDir)) {
    for (const name of readdirSync(metasystemSamplesDir).sort()) {
      const fullPath = resolve(metasystemSamplesDir, name);
      if (name.endsWith('.gwf')) {
        const { document, warnings } = readGwf(new Uint8Array(readFileSync(fullPath)));
        const exported = writeScs(document);
        cases.push({
          id: `metasystem-${name.replace(/\.[^.]+$/, '')}`,
          group: 'metasystem-samples',
          source: `standards/metasystem-samples/${name}`,
          scsText: exported.text,
          warnings: [...warnings, ...exported.warnings],
          strictZeroWarnings: true,
        });
      } else if (name.endsWith('.scs')) {
        const { document, warnings } = readScs(readFileSync(fullPath, 'utf8'));
        const exported = writeScs(document);
        cases.push({
          id: `metasystem-${name.replace(/\.[^.]+$/, '')}`,
          group: 'metasystem-samples',
          source: `standards/metasystem-samples/${name}`,
          scsText: exported.text,
          warnings: [...warnings, ...exported.warnings],
          strictZeroWarnings: true,
        });
      }
    }
  }

  return cases;
}

function collectExternalFixtureExports(externalRoot) {
  const candidateRelPaths = [
    'knowledge-base/infosec/infosec.scs',
    'knowledge-base/infosec/templates.scs',
    'knowledge-base/examples/subject_domain_of_universities/entities/bsuir.scs',
    'knowledge-base/examples/subject_domain_of_universities/templates/template_for_searching_students.scs',
  ];

  const cases = [];
  for (const rel of candidateRelPaths) {
    const abs = resolve(externalRoot, rel);
    if (!existsSync(abs)) {
      console.warn(`External fixture not found (skipped): ${abs}`);
      continue;
    }
    const { document, warnings } = readScs(readFileSync(abs, 'utf8'));
    const exported = writeScs(document);
    const base = rel
      .split('/')
      .pop()
      .replace(/\.scs$/, '');
    cases.push({
      id: `external-${base}`,
      group: 'external-kb',
      source: rel,
      scsText: exported.text,
      warnings: [...warnings, ...exported.warnings],
    });
  }

  return cases;
}

function detectBuilderRunner(scMachineImage) {
  const envBin = process.env.SC_BUILDER_BIN;
  if (envBin) {
    return { mode: 'native', bin: envBin };
  }
  const dockerCheck = runCommand('docker', ['info'], { stdio: 'ignore' });
  if (dockerCheck.status === 0) {
    return { mode: 'docker', image: scMachineImage };
  }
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

function runScBuilderForCase(runner, caseDir, scsFileName) {
  const caseRelDir = relative(TMP_ROOT, caseDir).replaceAll('\\', '/');

  if (runner.mode === 'native') {
    const iniPath = resolve(TMP_ROOT, 'sc-builder-native.ini');
    const outDir = resolve(TMP_ROOT, 'kb-bin');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(iniPath, buildIniText(outDir), 'utf8');
    return runCommand(runner.bin, ['--clear', '-c', iniPath, '-i', caseDir, '-o', outDir]);
  }

  const iniPath = resolve(TMP_ROOT, 'sc-builder-docker.ini');
  mkdirSync(resolve(TMP_ROOT, 'kb-bin'), { recursive: true });
  writeFileSync(iniPath, buildIniText('/kb-check/kb-bin'), 'utf8');

  return runCommand(
    'docker',
    [
      'run',
      '--rm',
      '--platform',
      'linux/amd64',
      '-v',
      `${TMP_ROOT}:/kb-check`,
      '--entrypoint',
      '/sc-machine/build/Release/bin/sc-builder',
      runner.image,
      '--clear',
      '-c',
      '/kb-check/sc-builder-docker.ini',
      '-i',
      `/kb-check/${caseRelDir}`,
      '-o',
      '/kb-check/kb-bin',
    ],
    {
      env: { ...process.env, FILE_NAME: scsFileName },
    },
  );
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');

function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasBuilderFailure(result, scsFileName) {
  const combined = stripAnsi(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (result.error || result.status !== 0) return true;
  if (
    /Exception\w+Error|ExceptionInvalid\w+|Parse error at line \d+|\[Error\]|Build failed|sc-builder.*Error:/i.test(
      combined,
    )
  ) {
    return true;
  }
  const escapedFile = escapeRegExp(scsFileName);
  const singleLineOk = new RegExp(`\\[\\d+/\\d+\\]:[^\\n]*${escapedFile}[^\\n]*-\\s*ok\\s*$`, 'im');
  if (singleLineOk.test(combined)) return false;

  // Handle sc-builder warning lines printed between `<file> - ` and `\nok`.
  const lines = combined.split(/\r?\n/);
  const startRe = new RegExp(`^\\[\\d+/\\d+\\]:[^\\n]*${escapedFile}[^\\n]*-`, 'i');
  for (let i = 0; i < lines.length; i++) {
    if (!startRe.test(lines[i] ?? '')) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const trimmed = (lines[j] ?? '').trim().toLowerCase();
      if (trimmed === 'ok') return false;
      if (trimmed === 'failed' || /^(?:\[\d+\/\d+\]:|clean state\.\.\.)/.test(trimmed)) return true;
    }
  }
  return true;
}

/**
 * Verifies that a negative self-test failed inside `sc-builder` with the expected parse-error reason
 * (`Parse error at line ...` / `ExceptionParseError`) rather than Docker/runner startup errors (`exit 125..127`).
 */
export function hasExpectedNegativeFailure(
  result,
  scsFileName,
  expectedErrorRe = /ExceptionParseError|Parse error at line \d+/i,
) {
  if (result.error || result.status === 125 || result.status === 126 || result.status === 127) {
    return false;
  }
  if (!hasBuilderFailure(result, scsFileName)) return false;
  const combined = stripAnsi(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (!expectedErrorRe.test(combined)) return false;
  const escapedFile = escapeRegExp(scsFileName);
  const fileLineRe = new RegExp(`\\[\\d+/\\d+\\]:[^\\n]*${escapedFile}[^\\n]*-`, 'i');
  return fileLineRe.test(combined) && /\bfailed\b/i.test(combined);
}

/** Returns clean 0.10 fixtures that unexpectedly produced serializer/parser warnings. */
export function findUnexpectedFixtureWarnings(cases) {
  const failures = [];
  for (const c of cases) {
    if (c.strictZeroWarnings && Array.isArray(c.warnings) && c.warnings.length > 0) {
      failures.push({ id: c.id, source: c.source, warnings: c.warnings });
    }
  }
  return failures;
}

function writeSummary(results, skippedBuilderReason, scMachineImage) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    `### OSTIS Upstream Contract (\`${scMachineImage}\`)`,
    '',
    '| Fixture | Source | SCs Lines | Status |',
    '| :--- | :--- | ---: | :--- |',
  ];

  for (const r of results) {
    lines.push(`| \`${r.id}\` | \`${r.source}\` | ${r.lineCount} | ${r.statusLabel} |`);
  }

  if (skippedBuilderReason) {
    lines.push('', `> Note: ${skippedBuilderReason}`);
  }
  appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

function main() {
  let parsedArgs;
  try {
    parsedArgs = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  if (parsedArgs.help) {
    console.log('Usage: node scripts/check-upstream.mjs [--require-builder] [--skip-check] [--external-kb <dir>]');
    process.exit(0);
  }
  const { requireBuilder, externalKbDir, skipCheck } = parsedArgs;
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const scMachineImage = process.env.SC_MACHINE_IMAGE || lock.scMachineImage;

  try {
    enforceMaxSourceLoc(500);
    console.log('Source file size gate passed (all src/*.{ts,tsx} <= 500 LOC).');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  if (!skipCheck) {
    console.log('1/3 Running `npm run check` ...');
    const checkRes = runCommand('npm', ['run', 'check'], { stdio: 'inherit' });
    if (checkRes.status !== 0) {
      process.exit(checkRes.status ?? 1);
    }
  } else {
    console.log('1/3 Skipping `npm run check` (--skip-check).');
  }

  console.log('2/3 Exporting SCs fixtures to .tmp/upstream-check/ ...');
  rmSync(TMP_ROOT, { recursive: true, force: true });
  mkdirSync(TMP_ROOT, { recursive: true });

  const cases = [...collectFixtureExports(), ...collectExtraGateExports()];
  if (externalKbDir) {
    cases.push(...collectExternalFixtureExports(externalKbDir));
  }

  const warningViolations = findUnexpectedFixtureWarnings(cases);
  if (warningViolations.length > 0) {
    console.error('Unexpected warnings on strict OSTIS 0.10 fixtures:');
    for (const v of warningViolations) {
      console.error(`  FAIL [${v.id}] (${v.source}): ${v.warnings.join('; ')}`);
    }
    process.exit(1);
  }

  for (const c of cases) {
    const caseDir = resolve(TMP_ROOT, 'cases', c.id);
    mkdirSync(caseDir, { recursive: true });
    c.caseDir = caseDir;
    c.scsFileName = `${c.id}.scs`;
    c.lineCount = c.scsText.split('\n').length;
    writeFileSync(resolve(caseDir, c.scsFileName), c.scsText, 'utf8');
  }
  console.log(`Exported ${cases.length} SCs files.`);

  const runner = detectBuilderRunner(scMachineImage);
  if (runner === null) {
    const msg = `Docker daemon is not running and SC_BUILDER_BIN is unset; skipped live \`${scMachineImage}\` sc-builder compilation.`;
    if (requireBuilder) {
      console.error(`3/3 ERROR: ${msg}`);
      process.exit(1);
    }
    console.warn(`3/3 WARNING: ${msg}`);
    console.warn('Start Docker Desktop (or push to GitHub Actions) to run full sc-builder verification.');
    writeSummary(
      cases.map((c) => ({ ...c, statusLabel: 'Exported (sc-builder skipped locally)' })),
      msg,
      scMachineImage,
    );
    return;
  }

  console.log(
    `3/3 Compiling ${cases.length} exported SCs fixtures with real sc-builder (${runner.mode === 'native' ? runner.bin : runner.image}) ...`,
  );

  let failures = 0;
  const results = [];
  for (const c of cases) {
    const res = runScBuilderForCase(runner, c.caseDir, c.scsFileName);
    const failed = hasBuilderFailure(res, c.scsFileName);
    if (failed) {
      failures++;
      console.error(`  FAIL [${c.id}] (${c.source}) exit=${res.status}`);
      if (res.stdout) console.error(res.stdout.trim());
      if (res.stderr) console.error(res.stderr.trim());
      results.push({ ...c, statusLabel: 'FAILED' });
    } else {
      console.log(`  PASS [${c.id}] (${c.lineCount} lines)`);
      results.push({ ...c, statusLabel: 'PASS' });
    }
  }

  // Negative self-test: verify sc-builder rejects both synthetic invalid 0.10 SCs and our broken syntax sample.
  const negativeCases = [
    {
      id: 'negative-guard',
      source: 'synthetic invalid SCs',
      fileName: 'invalid.scs',
      content: 'a -/> b;;\n',
      expectedErrorRe: /ExceptionParseError|Parse error at line 1,2.*token recognition error/i,
      okLog: "  PASS [negative-guard] sc-builder rejected invalid connector '-/>'",
      failMsg: "  FAIL [negative-guard] sc-builder unexpectedly accepted invalid connector '-/>'!",
      okStatus: 'PASS (rejected invalid SCs)',
    },
    {
      id: 'negative-kr-syntax-error',
      source: 'src/app/samples/kr_variant_100_syntax_error.scs',
      fileName: 'kr_variant_100_syntax_error.scs',
      content: readFileSync(resolve(ROOT_DIR, 'src/app/samples/kr_variant_100_syntax_error.scs'), 'utf8'),
      expectedErrorRe: /ExceptionParseError|Parse error at line 13,0.*missing ';;'/i,
      okLog: '  PASS [negative-kr-syntax-error] sc-builder rejected kr_variant_100_syntax_error.scs',
      failMsg: '  FAIL [negative-kr-syntax-error] sc-builder unexpectedly accepted kr_variant_100_syntax_error.scs!',
      okStatus: 'PASS (rejected syntax error sample)',
    },
  ];
  for (const neg of negativeCases) {
    const negDir = resolve(TMP_ROOT, 'cases', `_${neg.id}`);
    mkdirSync(negDir, { recursive: true });
    writeFileSync(resolve(negDir, neg.fileName), neg.content, 'utf8');
    const negRes = runScBuilderForCase(runner, negDir, neg.fileName);
    if (!hasExpectedNegativeFailure(negRes, neg.fileName, neg.expectedErrorRe)) {
      failures++;
      console.error(`${neg.failMsg} (expected ${neg.expectedErrorRe} for ${neg.fileName}, exit=${negRes.status})`);
      if (negRes.stdout) console.error(negRes.stdout.trim());
      if (negRes.stderr) console.error(negRes.stderr.trim());
      results.push({
        id: neg.id,
        source: neg.source,
        lineCount: neg.content.split('\n').length,
        statusLabel: 'FAILED',
      });
    } else {
      console.log(neg.okLog);
      results.push({
        id: neg.id,
        source: neg.source,
        lineCount: neg.content.split('\n').length,
        statusLabel: neg.okStatus,
      });
    }
  }

  writeSummary(results, null, scMachineImage);

  if (failures > 0) {
    console.error(`sc-builder verification failed on ${failures} of ${cases.length} fixture(s).`);
    process.exit(1);
  }
  console.log(`All ${cases.length} fixture(s) compiled cleanly in real sc-builder (${scMachineImage})!`);
}

const isMainModule = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  main();
}
