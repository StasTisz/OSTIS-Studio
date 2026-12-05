#!/usr/bin/env node
/*
 * Synchronize upstream `ostis-ai/sc-machine` contract artifacts (`scs.g4` and
 * `sc_types.h` bit constants check) with `standards/upstream.lock.json`.
 *
 * Usage:
 *   npm run sync:upstream
 *   npm run sync:upstream -- --check
 *   npm run sync:upstream -- --ref 0.10.0
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = resolve(ROOT_DIR, 'standards/upstream.lock.json');

function parseArgs(argv) {
  let checkOnly = false;
  let ref = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--ref' && argv[i + 1]) {
      ref = argv[++i];
    } else if (arg?.startsWith('--ref=')) {
      ref = arg.slice('--ref='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/sync-upstream.mjs [--ref <branch|tag|sha>] [--check]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { checkOnly, ref };
}

function sha256Hex(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function extractConnectorsFromGrammar(grammarText) {
  const match = grammarText.match(/connector\s+returns\s*\[[^\]]+\]\s*:([\s\S]*?)\n\s*;/);
  if (!match) {
    throw new Error('Could not locate rule `connector` in scs.g4');
  }
  const body = match[1];
  const [activePart, deprecatedPart = ''] = body.split('// deprecated');
  const extractLiterals = (chunk) => [...chunk.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  return {
    active: extractLiterals(activePart),
    deprecated: extractLiterals(deprecatedPart),
  };
}

function diffSets(prevList, nextList) {
  const prev = new Set(prevList);
  const next = new Set(nextList);
  const added = nextList.filter((item) => !prev.has(item));
  const removed = prevList.filter((item) => !next.has(item));
  return { added, removed };
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'ostis-studio-upstream-sync' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return await res.text();
}

async function fetchLatestCommitSha(repo, path, ref) {
  const url = `https://api.github.com/repos/${repo}/commits?sha=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}&per_page=1`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ostis-studio-upstream-sync',
    },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return Array.isArray(data) && data[0]?.sha ? data[0].sha : null;
}

async function main() {
  const { checkOnly, ref: argRef } = parseArgs(process.argv.slice(2));
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const ref = argRef ?? lock.scMachineRef ?? 'main';
  const repo = lock.scMachineRepo;
  const grammarRelPath = lock.scsGrammar.path;
  const grammarLocalPath = resolve(ROOT_DIR, grammarRelPath);
  const grammarUpstreamPath = lock.scsGrammar.upstreamPath;

  const localGrammar = readFileSync(grammarLocalPath, 'utf8');
  const localHash = sha256Hex(localGrammar);
  const localConnectors = extractConnectorsFromGrammar(localGrammar);

  const rawUrl = `https://raw.githubusercontent.com/${repo}/${ref}/${grammarUpstreamPath}`;
  console.log(`Fetching ${rawUrl} ...`);
  const upstreamGrammar = await fetchText(rawUrl);
  const upstreamHash = sha256Hex(upstreamGrammar);
  const upstreamConnectors = extractConnectorsFromGrammar(upstreamGrammar);

  const activeDiff = diffSets(localConnectors.active, upstreamConnectors.active);
  const deprecatedDiff = diffSets(localConnectors.deprecated, upstreamConnectors.deprecated);

  if (localHash === upstreamHash && ref === lock.scMachineRef) {
    console.log(
      `Upstream scs.g4 is already in sync (${upstreamConnectors.active.length} active + ${upstreamConnectors.deprecated.length} deprecated connectors, sha256=${upstreamHash.slice(0, 12)}).`,
    );
    return;
  }

  console.log('Upstream scs.g4 differs from local copy:');
  if (activeDiff.added.length > 0) console.log(`  + Added active connectors: ${activeDiff.added.join(' ')}`);
  if (activeDiff.removed.length > 0) console.log(`  - Removed active connectors: ${activeDiff.removed.join(' ')}`);
  if (deprecatedDiff.added.length > 0) {
    console.log(`  + Added deprecated connectors: ${deprecatedDiff.added.join(' ')}`);
  }
  if (deprecatedDiff.removed.length > 0) {
    console.log(`  - Removed deprecated connectors: ${deprecatedDiff.removed.join(' ')}`);
  }

  if (checkOnly) {
    console.error('Drift detected (--check mode): run `npm run sync:upstream` and `npm run check:upstream`.');
    process.exit(1);
  }

  const commitSha = (await fetchLatestCommitSha(repo, grammarUpstreamPath, ref)) ?? lock.scsGrammar.commit;
  writeFileSync(grammarLocalPath, upstreamGrammar, 'utf8');

  const updatedLock = {
    ...lock,
    scMachineRef: ref,
    scsGrammar: {
      ...lock.scsGrammar,
      commit: commitSha,
      sha256: upstreamHash,
      connectorCount: upstreamConnectors.active.length,
      deprecatedConnectorCount: upstreamConnectors.deprecated.length,
    },
  };
  writeFileSync(LOCK_PATH, `${JSON.stringify(updatedLock, null, 2)}\n`, 'utf8');

  console.log(`Updated ${grammarRelPath} and standards/upstream.lock.json.`);
  console.log('Next step: run `npm run check:upstream` to verify mapping tables and sc-builder.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
