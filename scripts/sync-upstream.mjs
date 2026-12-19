#!/usr/bin/env node
/*
 * Synchronize upstream `ostis-ai/sc-machine` grammar (`scs.g4`), pinned Docker image tag,
 * and `docker/docker-compose.ostis.yml` default image with `standards/upstream.lock.json`.
 *
 * Usage:
 *   npm run sync:upstream
 *   npm run sync:upstream -- --check
 *   npm run sync:upstream -- --ref 0.10.2 --image 0.10.2
 *   npm run sync:upstream -- --image ostis/sc-machine:0.11.0
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = resolve(ROOT_DIR, 'standards/upstream.lock.json');
const COMPOSE_PATH = resolve(ROOT_DIR, 'docker/docker-compose.ostis.yml');

export const FETCH_TIMEOUT_MS = 15_000;

const VALID_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/@:-]*$/;
const COMPOSE_IMAGE_RE = /^([ \t]*image:\s*)(?:\$\{SC_MACHINE_IMAGE:-([^}\r\n]+)\}|(ostis\/sc-machine:[^\s#\r\n]+))/m;

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export function normalizeImageArg(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || !VALID_IMAGE_RE.test(trimmed)) {
    throw new CliUsageError(`Invalid --image value: "${raw}"`);
  }
  return trimmed.includes('/') || trimmed.includes(':') ? trimmed : `ostis/sc-machine:${trimmed}`;
}

function normalizeRefArg(raw, flagLabel) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) {
    throw new CliUsageError(`Invalid ${flagLabel} value: "${raw}"`);
  }
  return trimmed;
}

function readRequiredArgValue(argv, index, flagName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    throw new CliUsageError(`Missing value for ${flagName}`);
  }
  return value;
}

export function parseArgs(argv) {
  let checkOnly = false;
  let ref = null;
  let image = null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--ref') {
      ref = normalizeRefArg(readRequiredArgValue(argv, i++, '--ref'), '--ref');
    } else if (arg?.startsWith('--ref=')) {
      ref = normalizeRefArg(arg.slice('--ref='.length), '--ref');
    } else if (arg === '--image') {
      image = normalizeImageArg(readRequiredArgValue(argv, i++, '--image'));
    } else if (arg?.startsWith('--image=')) {
      image = normalizeImageArg(arg.slice('--image='.length));
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      throw new CliUsageError(`Unknown argument: ${arg}`);
    }
  }
  return { checkOnly, ref, image, help };
}

export function sha256Hex(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function stripBlockComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

export function extractConnectorsFromGrammar(grammarText) {
  const match = grammarText.match(/connector\s+returns\s*\[[^\]]+\]\s*:([\s\S]*?)\n\s*;/);
  if (!match) {
    throw new Error('Could not locate rule `connector` in scs.g4');
  }
  // Remove C++ action block `{ ... }` if present and strip block comments before scanning literals.
  const withoutBlocks = stripBlockComments(match[1]).replace(/\{[\s\S]*$/, '');
  const active = [];
  const deprecated = [];
  let inDeprecated = false;

  for (const rawLine of withoutBlocks.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('//');
    const codePart = commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine;
    const commentPart = commentIdx >= 0 ? rawLine.slice(commentIdx + 2) : '';

    for (const literalMatch of codePart.matchAll(/'([^']+)'/g)) {
      if (inDeprecated) deprecated.push(literalMatch[1]);
      else active.push(literalMatch[1]);
    }
    if (!inDeprecated && /^\s*deprecated\b/i.test(commentPart)) {
      inDeprecated = true;
    }
  }
  return { active, deprecated };
}

export function diffSets(prevList, nextList) {
  const prev = new Set(prevList);
  const next = new Set(nextList);
  const added = nextList.filter((item) => !prev.has(item));
  const removed = prevList.filter((item) => !next.has(item));
  return { added, removed };
}

export function buildRawGrammarUrl(repo, ref, upstreamPath) {
  const encodedRef = ref.split('/').map(encodeURIComponent).join('/');
  const encodedPath = upstreamPath.split('/').map(encodeURIComponent).join('/');
  return `https://raw.githubusercontent.com/${repo}/${encodedRef}/${encodedPath}`;
}

export function extractComposeDefaultImage(composeText) {
  const match = COMPOSE_IMAGE_RE.exec(composeText);
  return match ? (match[2] ?? match[3] ?? null) : null;
}

export function applyComposeImageUpdate(composeText, nextImage) {
  if (!COMPOSE_IMAGE_RE.test(composeText)) {
    throw new Error('Could not locate sc-machine `image:` entry in docker/docker-compose.ostis.yml');
  }
  return composeText.replace(COMPOSE_IMAGE_RE, (_match, prefix) => `${prefix}\${SC_MACHINE_IMAGE:-${nextImage}}`);
}

export function evaluateSyncState({ localGrammar, upstreamGrammar, lock, ref, nextImage, composeText }) {
  const localHash = sha256Hex(localGrammar);
  const upstreamHash = sha256Hex(upstreamGrammar);
  const localConnectors = extractConnectorsFromGrammar(localGrammar);
  const upstreamConnectors = extractConnectorsFromGrammar(upstreamGrammar);
  const activeDiff = diffSets(localConnectors.active, upstreamConnectors.active);
  const deprecatedDiff = diffSets(localConnectors.deprecated, upstreamConnectors.deprecated);
  const imageChanged = nextImage !== lock.scMachineImage;
  const lockGrammarDrifted =
    lock.scsGrammar.sha256 !== upstreamHash ||
    lock.scsGrammar.connectorCount !== upstreamConnectors.active.length ||
    lock.scsGrammar.deprecatedConnectorCount !== upstreamConnectors.deprecated.length;

  const hasCompose = composeText !== null;
  const composeDefaultImage = hasCompose ? extractComposeDefaultImage(composeText) : null;
  const composeDrifted = hasCompose && composeDefaultImage !== nextImage;
  const inSync =
    localHash === upstreamHash && !lockGrammarDrifted && ref === lock.scMachineRef && !imageChanged && !composeDrifted;

  // Validate compose replacement upfront before writing any files to keep sync atomic.
  const updatedCompose =
    !inSync && hasCompose && (imageChanged || composeDrifted)
      ? applyComposeImageUpdate(composeText, nextImage)
      : composeText;

  return {
    inSync,
    localHash,
    upstreamHash,
    localConnectors,
    upstreamConnectors,
    activeDiff,
    deprecatedDiff,
    imageChanged,
    lockGrammarDrifted,
    composeDefaultImage,
    composeDrifted,
    updatedCompose,
  };
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'ostis-studio-upstream-sync' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return await res.text();
}

async function fetchLatestCommitSha(repo, path, ref) {
  const url = `https://api.github.com/repos/${repo}/commits?sha=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}&per_page=1`;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'ostis-studio-upstream-sync',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        sha: null,
        warning: `Could not fetch upstream commit SHA (HTTP ${res.status}); keeping existing lock commit`,
      };
    }
    const data = await res.json();
    const sha = Array.isArray(data) && typeof data[0]?.sha === 'string' ? data[0].sha : null;
    if (sha === null) {
      return { sha: null, warning: 'GitHub commits API returned no commit SHA; keeping existing lock commit' };
    }
    return { sha, warning: null };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { sha: null, warning: `Could not fetch upstream commit SHA (${detail}); keeping existing lock commit` };
  }
}

async function main() {
  const { checkOnly, ref: argRef, image: argImage, help } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log('Usage: node scripts/sync-upstream.mjs [--ref <branch|tag|sha>] [--image <image|tag>] [--check]');
    return;
  }

  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const ref = argRef ?? lock.scMachineRef ?? 'main';
  const nextImage = argImage ?? lock.scMachineImage;
  const repo = lock.scMachineRepo;
  const grammarRelPath = lock.scsGrammar.path;
  const grammarLocalPath = resolve(ROOT_DIR, grammarRelPath);
  const grammarUpstreamPath = lock.scsGrammar.upstreamPath;

  const localGrammar = readFileSync(grammarLocalPath, 'utf8');
  const rawUrl = buildRawGrammarUrl(repo, ref, grammarUpstreamPath);
  console.log(`Fetching ${rawUrl} ...`);
  const upstreamGrammar = await fetchText(rawUrl);

  const hasCompose = existsSync(COMPOSE_PATH);
  const composeText = hasCompose ? readFileSync(COMPOSE_PATH, 'utf8') : null;
  const state = evaluateSyncState({ localGrammar, upstreamGrammar, lock, ref, nextImage, composeText });

  if (state.inSync) {
    console.log(
      `Upstream scs.g4 is already in sync (${state.upstreamConnectors.active.length} active + ${state.upstreamConnectors.deprecated.length} deprecated connectors, image=${lock.scMachineImage}, sha256=${state.upstreamHash.slice(0, 12)}).`,
    );
    return;
  }

  if (state.imageChanged) {
    console.log(`sc-machine image change: ${lock.scMachineImage} -> ${nextImage}`);
  }
  if (state.composeDrifted) {
    console.log(
      `docker/docker-compose.ostis.yml image drift: ${state.composeDefaultImage ?? '(missing/unrecognized image line)'} -> ${nextImage}`,
    );
  }
  if (state.lockGrammarDrifted && state.localHash === state.upstreamHash) {
    console.log('standards/upstream.lock.json scsGrammar metadata differs from local scs.g4.');
  }
  if (state.localHash !== state.upstreamHash) {
    console.log('Upstream scs.g4 differs from local copy:');
    if (state.activeDiff.added.length > 0) {
      console.log(`  + Added active connectors: ${state.activeDiff.added.join(' ')}`);
    }
    if (state.activeDiff.removed.length > 0) {
      console.log(`  - Removed active connectors: ${state.activeDiff.removed.join(' ')}`);
    }
    if (state.deprecatedDiff.added.length > 0) {
      console.log(`  + Added deprecated connectors: ${state.deprecatedDiff.added.join(' ')}`);
    }
    if (state.deprecatedDiff.removed.length > 0) {
      console.log(`  - Removed deprecated connectors: ${state.deprecatedDiff.removed.join(' ')}`);
    }
  }

  if (checkOnly) {
    console.error('Drift detected (--check mode): run `npm run sync:upstream` and `npm run check:upstream`.');
    process.exit(1);
  }

  const commitResult = await fetchLatestCommitSha(repo, grammarUpstreamPath, ref);
  if (commitResult.warning !== null) {
    console.warn(`Warning: ${commitResult.warning}`);
  }
  const commitSha = commitResult.sha ?? lock.scsGrammar.commit;

  const updatedLock = {
    ...lock,
    scMachineImage: nextImage,
    scMachineRef: ref,
    scsGrammar: {
      ...lock.scsGrammar,
      commit: commitSha,
      sha256: state.upstreamHash,
      connectorCount: state.upstreamConnectors.active.length,
      deprecatedConnectorCount: state.upstreamConnectors.deprecated.length,
    },
  };

  writeFileSync(grammarLocalPath, upstreamGrammar, 'utf8');
  writeFileSync(LOCK_PATH, `${JSON.stringify(updatedLock, null, 2)}\n`, 'utf8');
  if (hasCompose && (state.imageChanged || state.composeDrifted) && state.updatedCompose !== null) {
    writeFileSync(COMPOSE_PATH, state.updatedCompose, 'utf8');
    console.log(`Updated docker/docker-compose.ostis.yml default image to ${nextImage}.`);
  }

  console.log(`Updated ${grammarRelPath} and standards/upstream.lock.json.`);
  console.log('Next step: run `npm run check:upstream` to verify mapping tables and sc-builder.');
}

const isMainModule = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(err instanceof CliUsageError ? 2 : 1);
  });
}
