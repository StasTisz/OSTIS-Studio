/*
 * Deterministic structural SCg auto-layout (pure ES2023, zero DOM).
 *
 * Orchestrates full (`computeFullScgLayout`) and incremental (`computeIncrementalLayout`) layout:
 * 1. `context.ts`   — scope tree (cycle-safe), bus index, incident pairs, working positions.
 * 2. `satellites.ts`— edge attributes and link language tags taken out of the primary graph.
 * 3. `primaryGraph.ts` + `splitIntoComponents` — items, edges, footprints, components.
 * 4. `components.ts`+ `sugiyama.ts` — LR layered placement, edge routing, satellite placement.
 * 5. `packing.ts`   — shelf packing of components; the scope contour tightens around its content.
 * 6. `buses.ts`     — existing buses follow their owner nodes.
 * 7. `incremental.ts` — pure pinned-element incremental layout for `@ostis-studio-layout:v1` & Stage 2 sync.
 *
 * The golden tests (`tests/golden.test.ts`) pin the exact coordinates on every real KBE sample.
 */

import type { ScgDocument } from '../../core/model.ts';
import { computeFullScgLayout } from './full.ts';
import { computeIncrementalLayout } from './incremental.ts';
import type { LayoutOptions, LayoutSnapshot } from './types.ts';

/** Runs hierarchical SCg auto-layout (full or incremental when `options.pinnedIds` is set) and writes positions into `doc`. */
export function layoutScgDocument(doc: ScgDocument, options: LayoutOptions = {}): void {
  const snapshot = computeScgLayout(doc, options);
  for (const [id, pos] of snapshot.nodePositions) {
    const el = doc.elements.get(id);
    if (el?.kind === 'node') el.pos = { x: pos.x, y: pos.y };
  }
  for (const [id, shape] of snapshot.pairShapes) {
    const el = doc.elements.get(id);
    if (el?.kind === 'pair') {
      el.points = shape.points.map((p) => ({ x: p.x, y: p.y }));
      el.beginDot = shape.beginDot;
      el.endDot = shape.endDot;
    }
  }
  for (const [id, pts] of snapshot.busPoints) {
    const el = doc.elements.get(id);
    if (el?.kind === 'bus') el.points = pts.map((p) => ({ x: p.x, y: p.y }));
  }
  for (const [id, pts] of snapshot.contourPoints) {
    const el = doc.elements.get(id);
    if (el?.kind === 'contour') el.points = pts.map((p) => ({ x: p.x, y: p.y }));
  }
}

/** Computes layout coordinates without touching the document (delegates to incremental mode when `options.pinnedIds` is non-empty). */
export function computeScgLayout(doc: ScgDocument, options: LayoutOptions = {}): LayoutSnapshot {
  if (options.pinnedIds !== undefined && options.pinnedIds.size > 0) {
    return computeIncrementalLayout(doc, options.pinnedIds, options);
  }
  return computeFullScgLayout(doc, options);
}

export { computeIncrementalLayout } from './incremental.ts';
export type { LayoutOptions, LayoutSnapshot } from './types.ts';
