/*
 * Golden-file helper for characterization tests: the exact output of a pure pipeline (SCs text,
 * auto-layout coordinates) is stored under `tests/golden/` and compared byte for byte.
 *
 * Regenerate deliberately, after checking that the change is intended:
 *   UPDATE_GOLDEN=1 node --test tests/golden.test.ts
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));

export function checkGolden(name: string, actual: string): void {
  const path = `${GOLDEN_DIR}${name}`;
  if (process.env['UPDATE_GOLDEN'] === '1') {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(path, actual);
    return;
  }
  const expected = readFileSync(path, 'utf8');
  assert.equal(
    actual,
    expected,
    `golden file ${name} differs from the current output; if the change is intended, regenerate with UPDATE_GOLDEN=1`,
  );
}
