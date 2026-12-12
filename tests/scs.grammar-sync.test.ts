/*
 * Verifies that `src/serialization/scs/mapping.ts` stays in 1-to-1 sync with the upstream
 * ANTLR4 grammar in `standards/scs-grammar/scs.g4`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SCS_ALL_CONNECTORS_BY_LENGTH,
  SCS_DEPRECATED_KEYNODES,
  SCS_NODE_TYPE_KEYNODES,
  SCS_RESERVED_KEYNODES,
  SCS_VALID_CONNECTORS,
  mapScsConnectorToPair,
  mapScsKeynodeToNodeStruct,
} from '../src/serialization/scs/mapping.ts';

const GRAMMAR_PATH = fileURLToPath(new URL('../standards/scs-grammar/scs.g4', import.meta.url));
const LOCK_PATH = fileURLToPath(new URL('../standards/upstream.lock.json', import.meta.url));
const COMPOSE_PATH = fileURLToPath(new URL('../docker/docker-compose.ostis.yml', import.meta.url));
const WORKFLOW_PATH = fileURLToPath(new URL('../.github/workflows/upstream-contract.yml', import.meta.url));

function extractRuleAlternatives(
  grammarText: string,
  ruleRegex: RegExp,
  ruleName: string,
): {
  active: string[];
  deprecated: string[];
} {
  const match = grammarText.match(ruleRegex);
  assert.ok(match?.[1], `${ruleName} rule must exist in standards/scs-grammar/scs.g4`);
  const [activePart = '', deprecatedPart = ''] = match[1].split('// deprecated');
  const literals = (chunk: string): string[] => [...chunk.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  return {
    active: literals(activePart),
    deprecated: literals(deprecatedPart),
  };
}

function parseGrammarConnectors(grammarText: string): {
  active: string[];
  deprecated: string[];
} {
  return extractRuleAlternatives(grammarText, /connector\s+returns\s*\[[^\]]+\]\s*:([\s\S]*?)\n\s*;/, 'connector');
}

function parseGrammarKeynodes(grammarText: string): {
  active: string[];
  deprecated: string[];
} {
  return extractRuleAlternatives(
    grammarText,
    /idtf_lvl1_preffix\s+returns\s*\[[^\]]+\]\s*:([\s\S]*?)\n\s*;/,
    'idtf_lvl1_preffix',
  );
}

test('scs.g4 checksum and connector counts match standards/upstream.lock.json', () => {
  const grammarText = readFileSync(GRAMMAR_PATH, 'utf8');
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as {
    scsGrammar: {
      sha256: string;
      connectorCount: number;
      deprecatedConnectorCount: number;
    };
  };

  const actualHash = createHash('sha256').update(grammarText, 'utf8').digest('hex');
  assert.equal(actualHash, lock.scsGrammar.sha256, 'scs.g4 sha256 differs from standards/upstream.lock.json');

  const { active, deprecated } = parseGrammarConnectors(grammarText);
  assert.equal(active.length, lock.scsGrammar.connectorCount);
  assert.equal(deprecated.length, lock.scsGrammar.deprecatedConnectorCount);
});

test('every active and deprecated connector in scs.g4 is synchronized with mapping.ts', () => {
  const grammarText = readFileSync(GRAMMAR_PATH, 'utf8');
  const { active, deprecated } = parseGrammarConnectors(grammarText);

  assert.equal(active.length, 105);
  assert.equal(deprecated.length, 8);

  const activeSet = new Set(active);
  assert.equal(SCS_VALID_CONNECTORS.size, activeSet.size);
  for (const conn of activeSet) {
    assert.ok(SCS_VALID_CONNECTORS.has(conn), `Missing active scs.g4 connector in mapping.ts: ${conn}`);
    assert.ok(mapScsConnectorToPair(conn) !== undefined, `Unmapped active connector: ${conn}`);
  }
  for (const conn of SCS_VALID_CONNECTORS) {
    assert.ok(activeSet.has(conn), `Extra connector in mapping.ts not found in scs.g4: ${conn}`);
  }

  const allSet = new Set([...SCS_ALL_CONNECTORS_BY_LENGTH, '<', '>']);
  for (const conn of [...active, ...deprecated]) {
    assert.ok(allSet.has(conn), `Connector missing from lexer table SCS_ALL_CONNECTORS_BY_LENGTH: ${conn}`);
    assert.ok(mapScsConnectorToPair(conn) !== undefined, `Unmapped connector: ${conn}`);
  }
});

test('every active and deprecated keynode in scs.g4 rule idtf_lvl1_preffix matches mapping.ts', () => {
  const grammarText = readFileSync(GRAMMAR_PATH, 'utf8');
  const { active, deprecated } = parseGrammarKeynodes(grammarText);

  const activeSet = new Set(active);
  const allSet = new Set([...active, ...deprecated]);

  assert.equal(activeSet.size, 14, 'expected 14 active keynodes in idtf_lvl1_preffix');
  assert.equal(allSet.size, 26, 'expected 26 unique keynodes (active + deprecated) in idtf_lvl1_preffix');
  assert.equal(SCS_RESERVED_KEYNODES.size, allSet.size);

  for (const keynode of allSet) {
    assert.ok(SCS_RESERVED_KEYNODES.has(keynode), `Missing scs.g4 keynode in SCS_RESERVED_KEYNODES: ${keynode}`);
    if (keynode.startsWith('sc_node') || keynode === 'sc_link' || keynode === 'sc_link_class') {
      assert.ok(SCS_NODE_TYPE_KEYNODES.has(keynode), `Missing node/link keynode in SCS_NODE_TYPE_KEYNODES: ${keynode}`);
      assert.ok(mapScsKeynodeToNodeStruct(keynode) !== undefined, `Unmapped keynode: ${keynode}`);
    }
  }
  for (const keynode of SCS_RESERVED_KEYNODES) {
    assert.ok(allSet.has(keynode), `Extra keynode in SCS_RESERVED_KEYNODES not found in scs.g4: ${keynode}`);
  }

  const deprecatedSet = new Set(deprecated);
  assert.equal(Object.keys(SCS_DEPRECATED_KEYNODES).length, deprecatedSet.size);
  for (const oldKeynode of deprecatedSet) {
    assert.ok(
      Object.hasOwn(SCS_DEPRECATED_KEYNODES, oldKeynode),
      `Missing deprecated scs.g4 keynode in SCS_DEPRECATED_KEYNODES: ${oldKeynode}`,
    );
    assert.ok(
      activeSet.has(SCS_DEPRECATED_KEYNODES[oldKeynode]!),
      `Canonical replacement for "${oldKeynode}" must be an active scs.g4 keynode`,
    );
  }
});

test('sc-machine Docker image uses standards/upstream.lock.json as single source of truth', () => {
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8')) as { scMachineImage: string };
  assert.match(lock.scMachineImage, /^ostis\/sc-machine:\d+\.\d+\.\d+$/);

  const composeText = readFileSync(COMPOSE_PATH, 'utf8');
  assert.ok(
    composeText.includes(`\${SC_MACHINE_IMAGE:-${lock.scMachineImage}}`),
    `docker/docker-compose.ostis.yml must default SC_MACHINE_IMAGE to ${lock.scMachineImage}`,
  );

  const workflowText = readFileSync(WORKFLOW_PATH, 'utf8');
  assert.doesNotMatch(
    workflowText,
    /ostis\/sc-machine:\d+\.\d+\.\d+/,
    '.github/workflows/upstream-contract.yml must resolve scMachineImage dynamically from standards/upstream.lock.json',
  );
  assert.ok(
    workflowText.includes('standards/upstream.lock.json'),
    '.github/workflows/upstream-contract.yml must read standards/upstream.lock.json',
  );
});
