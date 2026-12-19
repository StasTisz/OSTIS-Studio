import { readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SAMPLES_DIR = fileURLToPath(new URL('../../standards/gwf-samples/', import.meta.url));

/** Resolves a sample filename strictly under `standards/gwf-samples/`, rejecting path traversal. */
export function resolveSamplePath(name: string, samplesDir: string = SAMPLES_DIR): string {
  const base = resolve(samplesDir);
  const target = resolve(base, name);
  const rel = relative(base, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Sample path escapes samples directory: "${name}"`);
  }
  return target;
}

/** Names of the real KBE files kept under standards/gwf-samples. */
export function sampleNames(): string[] {
  return readdirSync(SAMPLES_DIR)
    .filter((name) => name.endsWith('.gwf'))
    .sort();
}

export function loadSample(name: string): Uint8Array {
  return new Uint8Array(readFileSync(resolveSamplePath(name)));
}
