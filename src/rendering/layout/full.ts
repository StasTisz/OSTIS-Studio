/*
 * Full hierarchical SCg auto-layout pass (pure ES2023, zero mutation of `doc`).
 * Separated from `index.ts` so `incremental.ts` can invoke it on unpinned subgraphs without circular imports.
 */

import type { ScgDocument } from '../../core/model.ts';
import { shiftUnroutedBuses } from './buses.ts';
import { layoutComponent } from './components.ts';
import { createLayoutContext } from './context.ts';
import { fitContourBox, packComponents } from './packing.ts';
import { buildPrimaryGraph, splitIntoComponents } from './primaryGraph.ts';
import { extractSatellites } from './satellites.ts';
import type { LayoutOptions, LayoutSnapshot } from './types.ts';

/** Computes a full bottom-up hierarchical layout snapshot without touching `doc`. */
export function computeFullScgLayout(doc: ScgDocument, options: LayoutOptions = {}): LayoutSnapshot {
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
