/*
 * Deterministic structural SCg auto-layout (pure ES2023, zero DOM).
 *
 * Orchestrates the phases, bottom-up over nested contours:
 * 1. `context.ts`   — scope tree (cycle-safe), bus index, incident pairs, working positions.
 * 2. `satellites.ts`— edge attributes and link language tags taken out of the primary graph.
 * 3. `primaryGraph.ts` + `splitIntoComponents` — items, edges, footprints, components.
 * 4. `components.ts`+ `sugiyama.ts` — LR layered placement, edge routing, satellite placement.
 * 5. `packing.ts`   — shelf packing of components; the scope contour tightens around its content.
 * 6. `buses.ts`     — existing buses follow their owner nodes.
 *
 * The golden tests (`tests/golden.test.ts`) pin the exact coordinates on every real KBE sample.
 */

import type { ScgDocument } from '../../core/model.ts';
import { shiftUnroutedBuses } from './buses.ts';
import { createLayoutContext } from './context.ts';
import { layoutComponent } from './components.ts';
import { layoutIncremental } from './incremental.ts';
import { fitContourBox, packComponents } from './packing.ts';
import { buildPrimaryGraph, splitIntoComponents } from './primaryGraph.ts';
import { extractSatellites } from './satellites.ts';
import type { LayoutOptions, LayoutSnapshot } from './types.ts';

/** Runs hierarchical SCg auto-layout (full or incremental when `options.pinnedIds` is set) and writes positions into `doc`. */
export function layoutScgDocument(doc: ScgDocument, options: LayoutOptions = {}): void {
  if (options.pinnedIds !== undefined && options.pinnedIds.size > 0) {
    layoutIncremental(doc, options.pinnedIds, options, computeScgLayout);
    return;
  }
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

/** Computes the new coordinates without touching the document. */
export function computeScgLayout(doc: ScgDocument, options: LayoutOptions = {}): LayoutSnapshot {
  const ctx = createLayoutContext(doc, options);

  const routedBusIds = new Set<string>();
  for (const scopeId of ctx.scopeOrder) {
    const scopeNodes = ctx.directNodesByScope.get(scopeId) ?? [];
    const scopeContours = ctx.directContoursByScope.get(scopeId) ?? [];
    const directItemIds = new Set<string>([...scopeNodes.map((n) => n.id), ...scopeContours.map((c) => c.id)]);

    const satellites = extractSatellites(ctx, scopeId, scopeNodes);
    const graph = buildPrimaryGraph(
      ctx,
      scopeId,
      scopeContours,
      scopeNodes,
      satellites.satelliteNodeIds,
      satellites.linkTagsByLinkId,
      satellites.edgeSatellitesByPair,
    );
    const components = splitIntoComponents(ctx, graph);

    const laidComponents = components.map((comp) =>
      layoutComponent(
        ctx,
        comp,
        graph.primaryEdges,
        graph.extents,
        satellites.edgeSatellitesByPair,
        satellites.linkTagsByLinkId,
      ),
    );
    for (const lc of laidComponents) {
      for (const bid of lc.busIds) routedBusIds.add(bid);
    }

    packComponents(ctx, laidComponents);
    fitContourBox(ctx, scopeId, directItemIds);
  }

  shiftUnroutedBuses(ctx, routedBusIds);
  return {
    nodePositions: ctx.positions.nodePositions,
    pairShapes: ctx.positions.pairShapes,
    busPoints: ctx.positions.busPoints,
    contourPoints: ctx.positions.contourPoints,
  };
}

export type { LayoutOptions, LayoutSnapshot } from './types.ts';
