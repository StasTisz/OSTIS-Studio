import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FETCH_TIMEOUT_MS,
  applyComposeImageUpdate,
  buildRawGrammarUrl,
  diffSets,
  evaluateSyncState,
  extractComposeDefaultImage,
  extractConnectorsFromGrammar,
  normalizeImageArg,
  parseArgs,
  sha256Hex,
  type UpstreamLockFile,
} from '../scripts/sync-upstream.mjs';

const SYNC_SCRIPT = fileURLToPath(new URL('../scripts/sync-upstream.mjs', import.meta.url));
const REAL_GRAMMAR_PATH = fileURLToPath(new URL('../standards/scs-grammar/scs.g4', import.meta.url));
const REAL_LOCK_PATH = fileURLToPath(new URL('../standards/upstream.lock.json', import.meta.url));
const REAL_COMPOSE_PATH = fileURLToPath(new URL('../docker/docker-compose.ostis.yml', import.meta.url));

test('normalizeImageArg and parseArgs accept valid CLI options and reject malformed values and flags', () => {
  assert.ok(FETCH_TIMEOUT_MS >= 1000);
  assert.equal(normalizeImageArg('0.11.0'), 'ostis/sc-machine:0.11.0');
  assert.equal(normalizeImageArg('ostis/sc-machine:0.10.2'), 'ostis/sc-machine:0.10.2');
  assert.equal(normalizeImageArg('ghcr.io/ostis-ai/sc-machine:latest'), 'ghcr.io/ostis-ai/sc-machine:latest');

  for (const bad of ['', '   ', '-flag', 'ostis/sc-machine:0.10 2', '0.10}injected', '0.10\nimage: evil', '$&']) {
    assert.throws(
      () => normalizeImageArg(bad),
      (err: unknown) => err instanceof Error && /Invalid --image value/.test(err.message),
      bad,
    );
  }

  assert.deepEqual(parseArgs(['--check', '--ref', '0.10.2', '--image=0.11.0']), {
    checkOnly: true,
    ref: '0.10.2',
    image: 'ostis/sc-machine:0.11.0',
    help: false,
  });
  assert.equal(parseArgs(['--help']).help, true);

  assert.throws(
    () => parseArgs(['--ref', 'bad ref']),
    (err: unknown) => err instanceof Error && /Invalid --ref value/.test(err.message),
  );
  assert.throws(
    () => parseArgs(['--ref']),
    (err: unknown) => err instanceof Error && /Missing value for --ref/.test(err.message),
  );
  assert.throws(
    () => parseArgs(['--bogus']),
    (err: unknown) => err instanceof Error && /Unknown argument: --bogus/.test(err.message),
  );

  // CLI exit codes: --help -> 0, unknown flag -> 2
  const cliHelp = spawnSync(process.execPath, [SYNC_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(cliHelp.status, 0);
  assert.match(cliHelp.stdout, /Usage: node scripts\/sync-upstream\.mjs/);

  const cliBad = spawnSync(process.execPath, [SYNC_SCRIPT, '--bogus-flag'], { encoding: 'utf8' });
  assert.equal(cliBad.status, 2);
  assert.match(cliBad.stderr, /Unknown argument: --bogus-flag/);
});

test('extractConnectorsFromGrammar, sha256Hex, diffSets, and buildRawGrammarUrl handle real scs.g4 and comment edge cases', () => {
  const realGrammar = readFileSync(REAL_GRAMMAR_PATH, 'utf8');
  const realLock = JSON.parse(readFileSync(REAL_LOCK_PATH, 'utf8')) as UpstreamLockFile;
  assert.equal(sha256Hex(realGrammar), realLock.scsGrammar.sha256);

  const realConnectors = extractConnectorsFromGrammar(realGrammar);
  assert.equal(realConnectors.active.length, realLock.scsGrammar.connectorCount);
  assert.equal(realConnectors.deprecated.length, realLock.scsGrammar.deprecatedConnectorCount);

  // Comments containing quoted strings, multiple `// deprecated` lines, and C++ action blocks must not corrupt extraction
  const syntheticGrammar = `
connector returns [std::string text]
  : c=('->' /* 'ignored_block' */ | '=>' // don't match 'ignored_line'
  // deprecated
  | '>' // deprecated again: 'ignored_after_second'
  | '<' )
    {
      char dummy = 'x';
      $ctx->text = $c->getText();
    }
  ;
`;
  assert.deepEqual(extractConnectorsFromGrammar(syntheticGrammar), {
    active: ['->', '=>'],
    deprecated: ['>', '<'],
  });

  assert.throws(
    () => extractConnectorsFromGrammar('grammar empty;'),
    (err: unknown) => err instanceof Error && /Could not locate rule `connector`/.test(err.message),
  );

  assert.deepEqual(diffSets(['->', '=>'], ['->', '~>']), { added: ['~>'], removed: ['=>'] });

  // Ref containing `#` or `?` must be URL-encoded per path segment
  assert.equal(
    buildRawGrammarUrl('ostis-ai/sc-machine', 'release/v1#rc?1', 'sc-memory/scs.g4'),
    'https://raw.githubusercontent.com/ostis-ai/sc-machine/release/v1%23rc%3F1/sc-memory/scs.g4',
  );
});

test('compose image parsing/updating ignores comments, avoids $& corruption, and evaluateSyncState fails atomically on bad compose', () => {
  const realCompose = readFileSync(REAL_COMPOSE_PATH, 'utf8');
  const realLock = JSON.parse(readFileSync(REAL_LOCK_PATH, 'utf8')) as UpstreamLockFile;
  assert.equal(extractComposeDefaultImage(realCompose), realLock.scMachineImage);

  // Commented `# image:` line must be ignored in favor of the real `image:` line
  const commentedCompose = [
    'services:',
    '  sc-machine:',
    '    # image: ostis/sc-machine:0.0.1',
    '    image: ${SC_MACHINE_IMAGE:-ostis/sc-machine:0.10.2}',
    '',
  ].join('\n');
  assert.equal(extractComposeDefaultImage(commentedCompose), 'ostis/sc-machine:0.10.2');
  const updated = applyComposeImageUpdate(commentedCompose, 'ostis/sc-machine:0.11.0');
  assert.match(updated, /# image: ostis\/sc-machine:0\.0\.1/);
  assert.match(updated, /^\s+image: \$\{SC_MACHINE_IMAGE:-ostis\/sc-machine:0\.11\.0\}$/m);

  // Special replacement tokens (`$&`, `$1`) in nextImage must not be expanded by String.prototype.replace
  const dollarSafe = applyComposeImageUpdate(commentedCompose, 'ostis/sc-machine:$&_$1');
  assert.ok(dollarSafe.includes('${SC_MACHINE_IMAGE:-ostis/sc-machine:$&_$1}'));

  // Missing active image line throws
  const noActiveImage = 'services:\n  sc-machine:\n    # image: ostis/sc-machine:0.10.2\n';
  assert.equal(extractComposeDefaultImage(noActiveImage), null);
  assert.throws(
    () => applyComposeImageUpdate(noActiveImage, 'ostis/sc-machine:0.11.0'),
    (err: unknown) => err instanceof Error && /Could not locate sc-machine `image:` entry/.test(err.message),
  );

  // evaluateSyncState: in-sync vs drift vs atomic validation failure before disk writes
  const realGrammar = readFileSync(REAL_GRAMMAR_PATH, 'utf8');
  const inSync = evaluateSyncState({
    localGrammar: realGrammar,
    upstreamGrammar: realGrammar,
    lock: realLock,
    ref: realLock.scMachineRef,
    nextImage: realLock.scMachineImage,
    composeText: realCompose,
  });
  assert.equal(inSync.inSync, true);
  assert.equal(inSync.composeDrifted, false);

  const imageDrift = evaluateSyncState({
    localGrammar: realGrammar,
    upstreamGrammar: realGrammar,
    lock: realLock,
    ref: realLock.scMachineRef,
    nextImage: 'ostis/sc-machine:0.11.0',
    composeText: realCompose,
  });
  assert.equal(imageDrift.inSync, false);
  assert.equal(imageDrift.imageChanged, true);
  assert.match(imageDrift.updatedCompose ?? '', /SC_MACHINE_IMAGE:-ostis\/sc-machine:0\.11\.0/);

  // Atomic guard: bad compose file must throw during evaluation (before any writeFileSync)
  assert.throws(
    () =>
      evaluateSyncState({
        localGrammar: realGrammar,
        upstreamGrammar: realGrammar,
        lock: realLock,
        ref: realLock.scMachineRef,
        nextImage: 'ostis/sc-machine:0.11.0',
        composeText: noActiveImage,
      }),
    (err: unknown) => err instanceof Error && /Could not locate sc-machine `image:` entry/.test(err.message),
  );
});
