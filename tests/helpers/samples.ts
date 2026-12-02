import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SAMPLES_DIR = fileURLToPath(new URL('../../standards/gwf-samples/', import.meta.url));

/** Names of the real KBE files kept under standards/gwf-samples. */
export function sampleNames(): string[] {
  return readdirSync(SAMPLES_DIR)
    .filter((name) => name.endsWith('.gwf'))
    .sort();
}

export function loadSample(name: string): Uint8Array {
  return new Uint8Array(readFileSync(SAMPLES_DIR + name));
}
