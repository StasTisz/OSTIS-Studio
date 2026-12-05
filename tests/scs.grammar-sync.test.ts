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
  mapScsConnectorToPair,
  SCS_ALL_CONNECTORS_BY_LENGTH,
  SCS_VALID_CONNECTORS,
} from '../src/serialization/scs/mapping.ts';

const GRAMMAR_PATH = fileURLToPath(new URL('../standards/scs-grammar/scs.g4', import.meta.url));
const LOCK_PATH = fileURLToPath(new URL('../standards/upstream.lock.json', import.meta.url));

function parseGrammarConnectors(grammarText: string): {
  active: string[];
  deprecated: string[];
} {
  const match = grammarText.match(/connector\s+returns\s*\[[^\]]+\]\s*:([\s\S]*?)\n\s*;/);
  assert.ok(match?.[1], 'connector rule must exist in standards/scs-grammar/scs.g4');
  const [activePart = '', deprecatedPart = ''] = match[1].split('// deprecated');
  const literals = (chunk: string): string[] => [...chunk.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  return {
    active: literals(activePart),
    deprecated: literals(deprecatedPart),
  };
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
