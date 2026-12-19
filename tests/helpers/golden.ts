/*
 * Golden-file helper for characterization tests: the exact output of a pure pipeline (SCs text,
 * auto-layout coordinates) is stored under `tests/golden/` and compared byte for byte.
 *
 * Regenerate deliberately, after checking that the change is intended:
 *   UPDATE_GOLDEN=1 node --test tests/golden.test.ts
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));

/** Resolves a golden fixture path strictly under `tests/golden/`, rejecting path traversal. */
export function resolveGoldenPath(name: string, goldenDir: string = GOLDEN_DIR): string {
  const base = resolve(goldenDir);
  const target = resolve(base, name);
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Golden path escapes golden directory: "${name}"`);
  }
  return target;
}

export function checkGolden(name: string, actual: string, goldenDir: string = GOLDEN_DIR): void {
  const target = resolveGoldenPath(name, goldenDir);
  if (process.env['UPDATE_GOLDEN'] === '1') {
    if (process.env['CI'] === 'true') {
      throw new Error('UPDATE_GOLDEN=1 is forbidden when CI=true');
    }
    mkdirSync(resolve(goldenDir), { recursive: true });
    writeFileSync(target, actual);
    return;
  }
  if (!existsSync(target)) {
    throw new Error(`Golden file "${name}" is missing (${target}); create it intentionally with UPDATE_GOLDEN=1`);
  }
  const expected = readFileSync(target, 'utf8');
  assert.equal(
    actual,
    expected,
    `golden file ${name} differs from the current output; if the change is intended, regenerate with UPDATE_GOLDEN=1`,
  );
}
