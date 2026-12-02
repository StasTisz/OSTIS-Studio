/*
 * Public facade of the SCs 0.10 reader: source text → `ScgDocument`. Pure ES2023 without
 * DOM/Node dependencies.
 *
 * Pipeline: `lexer.ts` (tokens) → `parser.ts` (IR, see `ir.ts`) → `builder.ts` (document).
 * Elements come without coordinates; the caller decides whether to run the SCg auto-layout
 * (`layoutScgDocument` in `rendering/layout/index.ts`), which is why this module does not depend
 * on `src/rendering/`.
 */

import type { ScgDocument } from '../../core/model.ts';
import { buildDocumentFromIr, type BuildOptions } from './builder.ts';
import { parseScs } from './parser.ts';

export { ScsParseError } from './error.ts';

export type ScsReadOptions = BuildOptions;

export interface ScsReadResult {
  readonly document: ScgDocument;
  readonly warnings: string[];
}

/**
 * Reads SCs source text. Throws `ScsParseError` (with 1-based line/column) on syntax errors;
 * semantic oddities the reader can work around come back as `warnings`.
 */
export function readScs(input: string, options: ScsReadOptions = {}): ScsReadResult {
  const ir = parseScs(input);
  return buildDocumentFromIr(ir, options);
}
