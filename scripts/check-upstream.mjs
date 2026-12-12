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

function parseArgs(argv) {
  let requireBuilder = process.env.CI === 'true';
  let externalKbDir = process.env.OSTIS_EXAMPLE_APP_DIR ?? null;
  let skipCheck = false;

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
      console.log('Usage: node scripts/check-upstream.mjs [--require-builder] [--skip-check] [--external-kb <dir>]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { requireBuilder, externalKbDir, skipCheck };
}

function runCommand(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function enforceMaxSourceLoc(maxLines = 500) {
  const srcRoot = resolve(ROOT_DIR, 'src');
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
          violations.push({ file: abs.slice(ROOT_DIR.length + 1), lines });
        }
      }
    }
  };
  walk(srcRoot);
  if (violations.length > 0) {
    console.error(`Source file size gate failed (limit ${maxLines} LOC):`);
    for (const v of violations) console.error(`  ${v.file}: ${v.lines} LOC`);
    process.exit(1);
  }
  console.log(`Source file size gate passed (all src/*.{ts,tsx} <= ${maxLines} LOC).`);
}

function buildAll105ConnectorsFixture() {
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
  const exported = writeScs(document);
  return {
    id: 'stress-all-105-connectors',
    group: 'stress-010',
    source: `synthetic ${connectors.length} active connectors`,
    scsText: exported.text,
    warnings: [...readWarnings, ...exported.warnings],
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

function hasBuilderFailure(result, scsFileName) {
  const combined = stripAnsi(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (result.error || result.status !== 0) return true;
  if (/Exception\w+Error|ExceptionInvalid\w+|\[Error\]|Build failed|sc-builder.*Error:/i.test(combined)) {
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
  const { requireBuilder, externalKbDir, skipCheck } = parseArgs(process.argv.slice(2));
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const scMachineImage = process.env.SC_MACHINE_IMAGE || lock.scMachineImage;

  enforceMaxSourceLoc(500);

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
      okLog: "  PASS [negative-guard] sc-builder rejected invalid connector '-/>'",
      failMsg: "  FAIL [negative-guard] sc-builder unexpectedly accepted invalid connector '-/>'!",
      okStatus: 'PASS (rejected invalid SCs)',
    },
    {
      id: 'negative-kr-syntax-error',
      source: 'src/app/samples/kr_variant_100_syntax_error.scs',
      fileName: 'kr_variant_100_syntax_error.scs',
      content: readFileSync(resolve(ROOT_DIR, 'src/app/samples/kr_variant_100_syntax_error.scs'), 'utf8'),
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
    if (!hasBuilderFailure(negRes, neg.fileName)) {
      failures++;
      console.error(neg.failMsg);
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

main();
