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
import { applyScsLayout } from './layoutImport.ts';
import { extractScsLayoutBlock } from './layoutSchema.ts';
import { parseScs } from './parser.ts';

export { ScsParseError } from './error.ts';

/** Options controlling SCs reading, semantic folding, and `@ostis-studio-layout:v1` restoration. */
export interface ScsReadOptions extends BuildOptions {
  /** Skip restoring any embedded `@ostis-studio-layout:v1` comment block. Default: false. */
  readonly ignoreLayout?: boolean;
}

/** Result of `readScs`: constructed `ScgDocument`, warnings, and optional restored layout IDs. */
export interface ScsReadResult {
  readonly document: ScgDocument;
  readonly warnings: string[];
  /** True when a valid `@ostis-studio-layout:v1` block restored at least one element's geometry. */
  readonly hasLayout?: boolean;
  /** Element ids whose geometry/topology was restored from `@ostis-studio-layout:v1`. */
  readonly layoutRestoredIds?: ReadonlySet<string>;
}

/**
 * Reads SCs source text. Throws `ScsParseError` (with 1-based line/column) on syntax errors;
 * semantic oddities the reader can work around come back as `warnings`. When an embedded
 * `@ostis-studio-layout:v1` comment block is present and valid, restores saved SCg geometry.
 */
export function readScs(input: string, options: ScsReadOptions = {}): ScsReadResult {
  const layout = options.ignoreLayout ? undefined : extractScsLayoutBlock(input);
  const ir = parseScs(input);
  if (layout === undefined) {
    return buildDocumentFromIr(ir, options);
  }

  const preservedLinkCounts = new Map<string, number>();
  const layoutNodeKeys = new Set<string>();
  for (const [key, entry] of Object.entries(layout.nodes)) {
    layoutNodeKeys.add(key);
    if (!key.includes('link:')) continue;
    const baseKey = key.replace(/#\d+$/, '');
    preservedLinkCounts.set(baseKey, (preservedLinkCounts.get(baseKey) ?? 0) + 1 + (entry.aliases?.length ?? 0));
  }
  const built = buildDocumentFromIr(ir, {
    ...options,
    foldMainIdtf: options.foldMainIdtf ?? layout.foldMainIdtf ?? true,
    preserveTopologyForLayout: true,
    preservedLinkCounts,
    layoutNodeKeys,
  });
  const restoredIds = applyScsLayout(built.document, layout);
  return {
    ...built,
    hasLayout: restoredIds.size > 0,
    ...(restoredIds.size > 0 ? { layoutRestoredIds: restoredIds } : {}),
  };
}
