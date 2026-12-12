/*
 * Primary graph of one scope: the items that take part in layering (nodes and child contours,
 * minus satellites), the pairs between them, and the footprint of every item.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgContour, ScgNode } from '../../core/model.ts';
import { ancestorChainOf, nodeExtent, proxyInScope, resolveBus } from './context.ts';
import type { EdgeSatellite, ExtentBox, LayoutContext, LinkTag, PrimaryEdge, PrimaryGraph } from './types.ts';

/** Extracts the primary items (non-satellite nodes + child contours), inter-item edges, and extents for `scopeId`. */
export function buildPrimaryGraph(
  ctx: LayoutContext,
  scopeId: string,
  scopeContours: readonly ScgContour[],
  scopeNodes: readonly ScgNode[],
  satelliteNodeIds: ReadonlySet<string>,
  linkTagsByLinkId: ReadonlyMap<string, readonly LinkTag[]>,
  edgeSatellitesByPair?: ReadonlyMap<string, readonly EdgeSatellite[]>,
): PrimaryGraph {
  const primaryIds: string[] = [
    ...scopeContours.map((c) => c.id),
    ...scopeNodes.filter((n) => !satelliteNodeIds.has(n.id)).map((n) => n.id),
  ];
  primaryIds.sort((a, b) => (ctx.orderRank.get(a) ?? 0) - (ctx.orderRank.get(b) ?? 0));
  const primarySet = new Set(primaryIds);

  const primaryEdges: PrimaryEdge[] = [];
  const adjUndirected = new Map<string, Set<string>>();
  for (const id of primaryIds) adjUndirected.set(id, new Set());

  for (const el of ctx.doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const from = proxyInScope(ctx, el.beginId, scopeId);
    const to = proxyInScope(ctx, el.endId, scopeId);
    if (from === undefined || to === undefined) continue;
    if (!primarySet.has(from) || !primarySet.has(to)) continue;
    // Pairs from another scope still belong here when their lowest common ancestor is this scope.
    if ((ctx.effectiveParent.get(el.id) ?? NO_PARENT) !== scopeId) {
      const beginAncestors = ancestorChainOf(ctx, resolveBus(ctx, el.beginId));
      const endAncestors = new Set(ancestorChainOf(ctx, resolveBus(ctx, el.endId)));
      const lca = beginAncestors.find((a) => endAncestors.has(a)) ?? NO_PARENT;
      if (lca !== scopeId) continue;
    }
    primaryEdges.push({ pairId: el.id, from, to });
    if (from !== to) {
      adjUndirected.get(from)?.add(to);
      adjUndirected.get(to)?.add(from);
    }
  }

  // Track nodes incident to attributed edges so their rows reserve clean headroom for edge satellites.
  const nodesWithEdgeSatellites = new Set<string>();
  if (edgeSatellitesByPair !== undefined) {
    for (const e of primaryEdges) {
      const sats = edgeSatellitesByPair.get(e.pairId);
      if (sats !== undefined && sats.length > 0) {
        nodesWithEdgeSatellites.add(e.from);
        nodesWithEdgeSatellites.add(e.to);
      }
    }
  }

  // Footprint of every primary item around its centre; link tags widen their host to the right.
  const extents = new Map<string, ExtentBox>();
  for (const id of primaryIds) {
    const el = ctx.doc.elements.get(id);
    if (el === undefined) continue;
    if (el.kind === 'node') {
      const base = nodeExtent(el, ctx.resolveLabel);
      const satTop = nodesWithEdgeSatellites.has(id) ? Math.max(base.top, 42) : base.top;
      const tags = linkTagsByLinkId.get(id);
      if (tags !== undefined && tags.length > 0) {
        let maxTagRight = 0;
        for (const tag of tags) {
          const tagExtent = nodeExtent(tag.node, ctx.resolveLabel);
          maxTagRight = Math.max(maxTagRight, 46 + tagExtent.left + tagExtent.right);
        }
        const extraTopBottom = Math.max(0, ((tags.length - 1) * 32) / 2);
        extents.set(id, {
          left: base.left,
          right: base.right + maxTagRight,
          top: Math.max(satTop, extraTopBottom + 18),
          bottom: Math.max(base.bottom, extraTopBottom + 18),
        });
      } else {
        extents.set(id, { ...base, top: satTop });
      }
    } else if (el.kind === 'contour') {
      const box = ctx.contourBoxes.get(id);
      if (box !== undefined) {
        const halfW = (box.maxX - box.minX) / 2;
        const halfH = (box.maxY - box.minY) / 2;
        extents.set(id, { left: halfW, right: halfW, top: halfH, bottom: halfH });
      } else {
        extents.set(id, { left: 80, right: 80, top: 50, bottom: 50 });
      }
    }
  }

  return { primaryIds, primaryEdges, adjUndirected, extents };
}

/** Connected components of the primary graph (BFS from each item in document order). */
export function splitIntoComponents(ctx: LayoutContext, graph: PrimaryGraph): string[][] {
  const components: string[][] = [];
  const componentOf = new Map<string, number>();
  for (const seed of graph.primaryIds) {
    if (componentOf.has(seed)) continue;
    const componentIndex = components.length;
    const component: string[] = [];
    const queue: string[] = [seed];
    componentOf.set(seed, componentIndex);
    for (let qi = 0; qi < queue.length; qi++) {
      const current = queue[qi]!;
      component.push(current);
      for (const neighbor of graph.adjUndirected.get(current) ?? []) {
        if (!componentOf.has(neighbor)) {
          componentOf.set(neighbor, componentIndex);
          queue.push(neighbor);
        }
      }
    }
    component.sort((a, b) => (ctx.orderRank.get(a) ?? 0) - (ctx.orderRank.get(b) ?? 0));
    components.push(component);
  }
  return components;
}
