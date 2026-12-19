#!/usr/bin/env node
/* CI guardian for `docs/verification-matrix.md` and the Anti-Fake Test Contract (6 checks). */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGEX_KW = new Set('return throw case in of typeof void delete new yield await else do'.split(' '));
const VALUE_FLAGS = { '--matrix': 'matrixPath', '--tests-dir': 'testsDir', '--scripts-dir': 'scriptsDir' };
const TRIVIA_RE = /(?:[ \t\r\n]|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const COMMENT_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
const STRING_RE = /'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/y;
const REGEX_RE = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+\/[a-z]*/iy;
const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/y;

class CliUsageError extends Error {}

export function parseArgs(argv) {
  const opts = {
    matrixPath: 'docs/verification-matrix.md',
    testsDir: 'tests',
    scriptsDir: 'scripts',
    allowAuditNeeded: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (Object.hasOwn(VALUE_FLAGS, flag)) {
      const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('-'))) throw new CliUsageError(`Missing value for ${flag}`);
      opts[VALUE_FLAGS[flag]] = val;
    } else if (arg === '--allow-audit-needed') opts.allowAuditNeeded = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new CliUsageError(`Unknown argument: ${arg}`);
  }
  return opts;
}

/** Splits a GFM table row on unescaped `|` (matching GitHub GFM and Prettier). */
const splitRow = (line) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, '|').trim());

export function parseMatrixTables(markdownText) {
  const lines = markdownText.replace(/\r\n?/g, '\n').split('\n');
  const rows = [];
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('## ')) {
      section = trimmed;
      continue;
    }
    const next = lines[i + 1]?.trim() ?? '';
    if (!trimmed.startsWith('|') || !next.includes('|') || !splitRow(next).every((c) => /^:?-{2,}:?$/.test(c)))
      continue;
    const headers = splitRow(trimmed);
    i += 2;
    if (/^(?:уровень|статус|волна)/i.test(headers[0] ?? '')) {
      while (i < lines.length && lines[i].trim().startsWith('|')) i++;
      i--;
      continue;
    }
    const [fileCol, oracleCol, statusCol] = [
      headers.findIndex((h) => /^(?:тест-файл|файл)/i.test(h)),
      headers.findIndex((h) => /^оракул$/i.test(h)),
      headers.findIndex((h) => /^статус$/i.test(h)),
    ];
    const isMissingSection = /^##\s+10\./.test(section) || /missing/i.test(section);
    for (; i < lines.length && lines[i].trim().startsWith('|'); i++) {
      const cells = splitRow(lines[i]);
      const src = fileCol >= 0 ? (cells[fileCol] ?? '') : cells.join(' ');
      const fileRefs = [...src.matchAll(/`((?:tests|scripts)\/[A-Za-z0-9._/-]+\.(?:ts|mjs))`/g)].map((m) => m[1]);
      rows.push({
        line: i + 1,
        section,
        isMissingSection,
        fileRefs,
        oracleCell: oracleCol >= 0 ? (cells[oracleCol] ?? '') : '',
        statusCell: statusCol >= 0 ? (cells[statusCol] ?? '') : '',
        columnCount: cells.length,
        expectedColumns: headers.length,
      });
    }
    i--;
  }
  return rows;
}

const matchAt = (re, text, idx) => ((re.lastIndex = idx), re.exec(text)?.[0] ?? null);
const newlinesIn = (text) => (text.match(/\n/g) ?? []).length;
const nextNonTriviaChar = (src, from) => src[from + (matchAt(TRIVIA_RE, src, from)?.length ?? 0)] ?? '';

/** Lexically scans TS/JS source for 0- or 1-argument `assert.throws` / `assert.rejects` calls. */
export function findBareAssertThrows(filePath, src) {
  const [hits, tpl, calls] = [[], [], []];
  let [line, prev, word, dotAssert] = [1, 'start', '', false];
  const markArg = () => calls.at(-1)?.depth === 1 && (calls.at(-1).has = true);
  const setPrev = (k, w = '', da = false) => ([prev, word, dotAssert] = [k, w, da]);

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') {
      if (ch === '\n') line++;
      continue;
    }
    const comment = ch === '/' ? matchAt(COMMENT_RE, src, i) : null;
    if (comment !== null) {
      [line, i] = [line + newlinesIn(comment), i + comment.length - 1];
      continue;
    }
    const str = ch === "'" || ch === '"' ? matchAt(STRING_RE, src, i) : null;
    if (str !== null) {
      markArg();
      [line, i] = [line + newlinesIn(str), i + str.length - 1];
      setPrev('val');
      continue;
    }
    const top = calls.at(-1);
    if (ch === '`' || (ch === '}' && tpl.at(-1) === 0)) {
      if (ch === '`') markArg();
      else if ((tpl.pop(), top && top.depth > 0)) top.depth--;
      const start = i;
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '`') break;
        else if (src[i] === '$' && src[i + 1] === '{') {
          tpl.push(0);
          if (top && top.depth > 0) top.depth++;
          [i, prev, word, dotAssert] = [i + 1, 'op', '', false];
          break;
        }
      }
      line += newlinesIn(src.slice(start, i + 1));
      if (src[i] === '`') setPrev('val');
      continue;
    }
    const isRegexCtx = prev === 'start' || prev === 'op' || (prev === 'id' && REGEX_KW.has(word));
    const regex = ch === '/' && isRegexCtx ? matchAt(REGEX_RE, src, i) : null;
    if (regex !== null) {
      markArg();
      i += regex.length - 1;
      setPrev('val');
      continue;
    }
    if (tpl.length > 0 && (ch === '{' || ch === '}')) tpl[tpl.length - 1] += ch === '{' ? 1 : -1;

    const ident = matchAt(IDENT_RE, src, i);
    if (ident !== null) {
      i += ident.length - 1;
      markArg();
      if (dotAssert && (ident === 'throws' || ident === 'rejects') && nextNonTriviaChar(src, i + 1) === '(')
        calls.push({ call: `assert.${ident}`, line, depth: 0, args: 0, has: false });
      setPrev(prev === 'op' && word === '.' ? 'prop' : 'id', ident);
    } else if (ch === '.') {
      markArg();
      setPrev('op', '.', prev === 'id' && word === 'assert');
    } else if (ch === '(' || ch === '[' || ch === '{') {
      if (ch !== '(') markArg();
      if (top && (ch === '(' || top.depth > 0) && top.depth++ > 0 && ch === '(') top.has = true;
      setPrev('op', ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (ch === ')' && top && --top.depth === 0) {
        if (top.has) top.args++;
        if (top.args < 2) hits.push({ file: filePath, line: top.line, call: top.call, argCount: top.args });
        calls.pop();
      } else if (ch !== ')' && top && top.depth > 0) top.depth--;
      setPrev(ch === '}' ? 'op' : 'val', ch);
    } else if (ch === ',') {
      if (top?.depth === 1 && top.has) [top.args, top.has] = [top.args + 1, false];
      setPrev('op', ',');
    } else if ((ch === '+' || ch === '-') && src[i + 1] === ch) {
      markArg();
      i++;
      setPrev(prev === 'id' || prev === 'prop' || prev === 'val' ? 'val' : 'op', ch + ch);
    } else {
      markArg();
      setPrev(/[0-9]/.test(ch) ? 'val' : 'op', ch);
    }
  }
  return hits;
}

export function verifyLiveT4Runners(rows, rootDir = ROOT_DIR) {
  const hasRunner = (ref) => {
    const abs = resolve(rootDir, ref);
    return existsSync(abs) && /(?:OSTIS_LIVE_WS_URL|sc-builder)/.test(readFileSync(abs, 'utf8'));
  };
  return rows
    .filter((r) => !r.isMissingSection && /\bT4\b/.test(r.oracleCell) && !r.fileRefs.some(hasRunner))
    .map((r) => `Matrix line ${r.line}: T4 oracle has no live runner (${r.fileRefs.join(', ') || 'none'})`);
}

function collectFiles(rootDir, subDir, pred, recursive = true) {
  const start = resolve(rootDir, subDir);
  if (!existsSync(start)) return [];
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = resolve(dir, e.name);
      if (e.isDirectory() && recursive) walk(abs);
      else if (e.isFile() && pred(e.name)) out.push(relative(rootDir, abs).replaceAll('\\', '/'));
    }
  };
  walk(start);
  return out.sort();
}

export function checkTestMatrix(options = {}) {
  const rootDir = resolve(options.rootDir ?? ROOT_DIR);
  const { matrixPath = 'docs/verification-matrix.md', testsDir = 'tests', scriptsDir = 'scripts' } = options;
  const allowAudit = options.allowAuditNeeded === true;
  const matrixText = readFileSync(resolve(rootDir, matrixPath), 'utf8');
  const rows = parseMatrixTables(matrixText);
  const coverageRows = rows.filter((r) => !r.isMissingSection);
  const refs = new Set(coverageRows.flatMap((r) => r.fileRefs));
  const violations = [];
  const diskAllTs = collectFiles(rootDir, testsDir, (n) => n.endsWith('.ts'));
  const diskTests = diskAllTs.filter((f) => f.endsWith('.test.ts'));
  const diskHelpers = collectFiles(rootDir, `${testsDir}/helpers`, (n) => n.endsWith('.ts'));
  const diskScripts = collectFiles(rootDir, scriptsDir, (n) => n.endsWith('.mjs'), false);

  for (const r of rows)
    if (r.columnCount !== r.expectedColumns)
      violations.push(`Check 1 (malformed table row): line ${r.line} has ${r.columnCount}/${r.expectedColumns} cols`);
  for (const f of [...diskTests, ...diskScripts])
    if (!refs.has(f)) violations.push(`Check 1 (untracked file): "${f}" is missing from ${matrixPath}`);
  for (const row of coverageRows) {
    for (const ref of row.fileRefs)
      if (!existsSync(resolve(rootDir, ref))) violations.push(`Check 1 (broken link): line ${row.line} -> "${ref}"`);
    const s = row.statusCell;
    const isAudit = /⚪\s*Audit needed/.test(s);
    if (/🔴|🟡|⚪\s*Missing/.test(s)) violations.push(`Check 2 (forbidden status): line ${row.line} has "${s}"`);
    else if (isAudit && !allowAudit) violations.push(`Check 2 (audit needed): line ${row.line}`);
    else if (!isAudit && !/🟢\s*Strong/.test(s))
      violations.push(`Check 2 (invalid status): line ${row.line} has "${s}"`);
  }
  violations.push(...verifyLiveT4Runners(rows, rootDir).map((m) => `Check 3 (T4 honesty): ${m}`));
  for (const ts of diskAllTs)
    for (const h of findBareAssertThrows(ts, readFileSync(resolve(rootDir, ts), 'utf8')))
      violations.push(`Check 4 (Anti-Fake Rule 1): ${h.file}:${h.line} bare ${h.call}() with ${h.argCount} arg(s)`);
  const sec2 = /^##\s+2\..*$/m.exec(matrixText)?.[0] ?? '';
  const [tm, sm] = [/`?(\d+)`?\s+тест-файл/i.exec(sec2), /`?(\d+)`?\s+скрипт/i.exec(sec2)];
  if (!tm || !sm) violations.push(`Check 5 (summary counters): cannot parse Section 2 heading "${sec2}"`);
  else {
    if (Number(tm[1]) !== diskTests.length)
      violations.push(`Check 5: Section 2 says ${tm[1]} test files, disk has ${diskTests.length}`);
    if (Number(sm[1]) !== diskScripts.length)
      violations.push(`Check 5: Section 2 says ${sm[1]} scripts, disk has ${diskScripts.length}`);
  }
  const sec9 = new Set(
    coverageRows.filter((r) => /^##\s+9\.|хелпер|helper/i.test(r.section)).flatMap((r) => r.fileRefs),
  );
  for (const h of diskHelpers)
    if (!sec9.has(h)) violations.push(`Check 6 (helper path): "${h}" must be listed by full path in Section 9`);
  const stats = { testFiles: diskTests.length, scripts: diskScripts.length, helpers: diskHelpers.length };
  return { ok: violations.length === 0, violations, stats: { ...stats, coverageRows: coverageRows.length } };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        'Usage: node scripts/check-test-matrix.mjs [--matrix <p>] [--tests-dir <p>] [--scripts-dir <p>] [--allow-audit-needed]',
      );
      process.exit(0);
    }
    const rootDir =
      isAbsolute(args.testsDir) && basename(args.testsDir) === 'tests'
        ? dirname(args.testsDir)
        : existsSync(resolve(process.cwd(), args.matrixPath))
          ? process.cwd()
          : ROOT_DIR;
    const { ok, violations, stats } = checkTestMatrix({ rootDir, ...args });
    if (!ok) {
      for (const v of violations) console.error(`FAIL: ${v}`);
      process.exit(1);
    }
    console.log(`Test matrix OK (${stats.testFiles} test files, ${stats.scripts} scripts, ${stats.helpers} helpers).`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(err instanceof CliUsageError ? 2 : 1);
  }
}
