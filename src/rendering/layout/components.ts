/*
 * Per-component placement: Sugiyama centres, routed edge polylines (dummy corridors, back-edge
 * perimeter arcs, parallel-edge fans, self-loops), 2D satellite placement, and component bounds.
 */

import type { Point, ScgNode } from '../../core/model.ts';
import { estimateLinkBox } from '../geometry.ts';
import { computeGroupBounds, placeAndResolveSatellites, type SatelliteTarget } from './bounds.ts';
import { routeComponentBuses, type BusAttachment } from './buses.ts';
import { addToList, nodeExtent, translateSubtree } from './context.ts';
import { layoutComponentSugiyama } from './sugiyama.ts';
import type {
  EdgeSatellite,
  ExtentBox,
  LaidOutComponent,
  LayoutContext,
  LinkTag,
  PrimaryEdge,
  SugiyamaResult,
} from './types.ts';

const FALLBACK_EXTENT: ExtentBox = { left: 16, right: 16, top: 20, bottom: 16 };
const SELF_LOOP_MIN_HEIGHT = 48;
const SELF_LOOP_HALF_WIDTH = 28;
const PARALLEL_FAN_STEP = 34;
const PARALLEL_ROUTED_STEP = 18;

interface PairRouteInfo {
  readonly polyline: readonly Point[];
  readonly segIndex: number;
}

function itemAnchorOf(ctx: LayoutContext, id: string): Point {
  const nodePos = ctx.positions.nodePositions.get(id);
  if (nodePos !== undefined) return nodePos;
  const contourBox = ctx.contourBoxes.get(id);
  if (contourBox !== undefined)
    return { x: (contourBox.minX + contourBox.maxX) / 2, y: (contourBox.minY + contourBox.maxY) / 2 };
  return { x: 0, y: 0 };
}

function offsetBendPolyline(start: Point, baseBends: readonly Point[], end: Point, offset: number): Point[] {
  if (Math.abs(offset) < 1e-6) return baseBends.map((p) => ({ x: p.x, y: p.y }));
  const full = [start, ...baseBends, end];
  const result: Point[] = [];
  for (let i = 1; i < full.length - 1; i++) {
    const prev = full[i - 1]!;
    const curr = full[i]!;
    const next = full[i + 1]!;
    const tx = next.x - prev.x;
    const ty = next.y - prev.y;
    const len = Math.hypot(tx, ty) || 1;
    const nx = -ty / len;
    const ny = tx / len;
    result.push({ x: curr.x + nx * offset, y: curr.y + ny * offset });
  }
  return result;
}

/** Routes self-loops, dummy/perimeter-routed edges, bus branches, and parallel-edge fans. */
function routeEdges(
  ctx: LayoutContext,
  compEdges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
  sugiyama: SugiyamaResult,
  busAttachments: ReadonlyMap<string, BusAttachment>,
): Map<string, PairRouteInfo> {
  const { pairShapes } = ctx.positions;
  const edgeGroups = new Map<string, PrimaryEdge[]>();
  for (const e of compEdges) {
    const key = sugiyama.backEdgeIds.has(e.pairId)
      ? `back:${e.from}\0${e.to}`
      : e.from < e.to
        ? `${e.from}\0${e.to}`
        : `${e.to}\0${e.from}`;
    addToList(edgeGroups, key, e);
  }

  const pairRoutes = new Map<string, PairRouteInfo>();
  const endpointsOf = (
    e: PrimaryEdge,
  ): { readonly a: Point; readonly b: Point; readonly beginDot: number; readonly endDot: number } => {
    const att = busAttachments.get(e.pairId);
    return {
      a: att?.beginPoint ?? itemAnchorOf(ctx, e.from),
      b: att?.endPoint ?? itemAnchorOf(ctx, e.to),
      beginDot: att?.beginDot ?? 0,
      endDot: att?.endDot ?? 0,
    };
  };

  for (const group of edgeGroups.values()) {
    const first = group[0]!;

    // Self-loops (single or stacked).
    if (first.from === first.to) {
      const center = itemAnchorOf(ctx, first.from);
      const extent = extents.get(first.from) ?? FALLBACK_EXTENT;
      for (let i = 0; i < group.length; i++) {
        const e = group[i]!;
        const loopY = center.y - Math.max(SELF_LOOP_MIN_HEIGHT, extent.top + 30) - i * 32;
        const bendStart = { x: center.x - SELF_LOOP_HALF_WIDTH - i * 8, y: loopY };
        const bendEnd = { x: center.x + SELF_LOOP_HALF_WIDTH + i * 8, y: loopY };
        pairShapes.set(e.pairId, { points: [bendStart, bendEnd], beginDot: 0, endDot: 0 });
        pairRoutes.set(e.pairId, { polyline: [center, bendStart, bendEnd, center], segIndex: 1 });
      }
      continue;
    }

    // A single pair between two items: apply Sugiyama dummy/perimeter bend points and bus dots.
    if (group.length === 1) {
      const { a, b, beginDot, endDot } = endpointsOf(first);
      const bends = (sugiyama.routedEdgePoints.get(first.pairId) ?? []).map((p) => ({ x: p.x, y: p.y }));
      pairShapes.set(first.pairId, { points: bends, beginDot, endDot });
      const polyline = [a, ...bends, b];
      pairRoutes.set(first.pairId, {
        polyline,
        segIndex: Math.floor((polyline.length - 1) / 2),
      });
      continue;
    }

    // Parallel pairs: check if base route already uses non-empty Sugiyama bends.
    const baseBends = sugiyama.routedEdgePoints.get(first.pairId);
    if (baseBends !== undefined && baseBends.length > 0) {
      const { a: baseStart, b: baseEnd } = endpointsOf(first);
      for (let i = 0; i < group.length; i++) {
        const e = group[i]!;
        const { a, b, beginDot, endDot } = endpointsOf(e);
        const offset = (i - (group.length - 1) / 2) * PARALLEL_ROUTED_STEP;
        const bends = offsetBendPolyline(baseStart, baseBends, baseEnd, offset);
        if (e.from !== first.from) bends.reverse();
        pairShapes.set(e.pairId, { points: bends, beginDot, endDot });
        const polyline = [a, ...bends, b];
        pairRoutes.set(e.pairId, {
          polyline,
          segIndex: Math.floor((polyline.length - 1) / 2),
        });
      }
      continue;
    }

    // Adjacent-layer parallel pairs: canonical midpoint perpendicular fan (respecting bus dots).
    const firstEndpoints = endpointsOf(first);
    const canonicalA = first.from < first.to ? firstEndpoints.a : firstEndpoints.b;
    const canonicalB = first.from < first.to ? firstEndpoints.b : firstEndpoints.a;
    const cdx = canonicalB.x - canonicalA.x;
    const cdy = canonicalB.y - canonicalA.y;
    const clen = Math.hypot(cdx, cdy) || 1;
    const nx = -cdy / clen;
    const ny = cdx / clen;
    const mx = (canonicalA.x + canonicalB.x) / 2;
    const my = (canonicalA.y + canonicalB.y) / 2;

    for (let i = 0; i < group.length; i++) {
      const e = group[i]!;
      const { a, b, beginDot, endDot } = endpointsOf(e);
      const offset = (i - (group.length - 1) / 2) * PARALLEL_FAN_STEP;
      const bend = { x: mx + nx * offset, y: my + ny * offset };
      pairShapes.set(e.pairId, { points: [bend], beginDot, endDot });
      pairRoutes.set(e.pairId, { polyline: [a, bend, b], segIndex: 0 });
    }
  }

  return pairRoutes;
}

/** Language tags stack vertically to the right of their link card. */
function placeLinkTags(
  ctx: LayoutContext,
  comp: readonly string[],
  linkTagsByLinkId: ReadonlyMap<string, readonly LinkTag[]>,
  allNodeIds: string[],
  pairIds: string[],
): void {
  for (const id of comp) {
    const tags = linkTagsByLinkId.get(id);
    const hostEl = ctx.doc.elements.get(id);
    if (tags === undefined || tags.length === 0 || hostEl?.kind !== 'node') continue;
    const hostPos = ctx.positions.nodePositions.get(id) ?? { x: 0, y: 0 };
    const linkBox = estimateLinkBox(hostEl);
    const startY = hostPos.y - ((tags.length - 1) * 32) / 2;
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i]!;
      ctx.positions.nodePositions.set(tag.node.id, { x: hostPos.x + linkBox.width / 2 + 44, y: startY + i * 32 });
      allNodeIds.push(tag.node.id);
      pairIds.push(tag.pair.id);
      ctx.positions.pairShapes.set(tag.pair.id, { points: [], beginDot: 0, endDot: 0 });
    }
  }
}

/** Collects edge-attribute satellites paired with their routed edge polyline info. */
function collectSatelliteTargets(
  ctx: LayoutContext,
  compEdges: readonly PrimaryEdge[],
  edgeSatellitesByPair: ReadonlyMap<string, readonly EdgeSatellite[]>,
  pairRoutes: ReadonlyMap<string, PairRouteInfo>,
  allNodeIds: string[],
  pairIds: string[],
): SatelliteTarget[] {
  const targets: SatelliteTarget[] = [];
  for (const e of compEdges) {
    const satellites = edgeSatellitesByPair.get(e.pairId);
    if (satellites === undefined || satellites.length === 0) continue;
    const route = pairRoutes.get(e.pairId);
    if (route === undefined) continue;
    for (let i = 0; i < satellites.length; i++) {
      const satellite = satellites[i]!;
      allNodeIds.push(satellite.node.id);
      pairIds.push(satellite.attrPair.id);
      ctx.positions.pairShapes.set(satellite.attrPair.id, {
        points: [],
        beginDot: 0,
        endDot: route.segIndex + 0.5,
      });
      targets.push({
        node: satellite.node,
        attrPairId: satellite.attrPair.id,
        polyline: route.polyline,
        segIndex: route.segIndex,
        siblingIndex: i,
      });
    }
  }
  return targets;
}

/** Places one connected component (plus its satellites) in local coordinates around (0, 0). */
export function layoutComponent(
  ctx: LayoutContext,
  comp: readonly string[],
  primaryEdges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
  edgeSatellitesByPair: ReadonlyMap<string, readonly EdgeSatellite[]>,
  linkTagsByLinkId: ReadonlyMap<string, readonly LinkTag[]>,
): LaidOutComponent {
  const compSet = new Set(comp);
  const compEdges = primaryEdges.filter((e) => compSet.has(e.from) && compSet.has(e.to));
  const { nodePositions } = ctx.positions;

  const foldableIds = new Set<string>();
  for (const id of comp) {
    if (ctx.doc.elements.get(id)?.kind === 'node' && !linkTagsByLinkId.has(id)) {
      foldableIds.add(id);
    }
  }

  const sugiyama = layoutComponentSugiyama(
    comp,
    compEdges,
    extents,
    ctx.options.layerGapX,
    ctx.options.rowGapY,
    foldableIds,
    ctx.hasBus,
  );

  // Apply centre shifts for contours/nodes inside this component (before packing).
  for (const id of comp) {
    const target = sugiyama.centers.get(id) ?? { x: 0, y: 0 };
    const el = ctx.doc.elements.get(id);
    if (el?.kind === 'node') {
      nodePositions.set(id, target);
    } else if (el?.kind === 'contour') {
      const currentBox = ctx.contourBoxes.get(id);
      if (currentBox !== undefined) {
        translateSubtree(
          ctx,
          id,
          target.x - (currentBox.minX + currentBox.maxX) / 2,
          target.y - (currentBox.minY + currentBox.maxY) / 2,
        );
      }
    }
  }

  const routedBuses = routeComponentBuses(ctx, comp, compEdges);
  const pairRoutes = routeEdges(ctx, compEdges, extents, sugiyama, routedBuses.attachments);

  const allNodeIds: string[] = [];
  for (const id of comp) {
    if (ctx.doc.elements.get(id)?.kind === 'node') allNodeIds.push(id);
  }
  const pairIds = compEdges.map((e) => e.pairId);

  placeLinkTags(ctx, comp, linkTagsByLinkId, allNodeIds, pairIds);
  const fixedNodeIds = [...allNodeIds];
  const satelliteTargets = collectSatelliteTargets(
    ctx,
    compEdges,
    edgeSatellitesByPair,
    pairRoutes,
    allNodeIds,
    pairIds,
  );

  const extentOf = (n: ScgNode): ExtentBox => nodeExtent(n, ctx.resolveLabel);

  if (satelliteTargets.length > 0) {
    placeAndResolveSatellites(
      satelliteTargets,
      comp,
      fixedNodeIds,
      ctx.doc,
      nodePositions,
      ctx.positions.pairShapes,
      ctx.contourBoxes,
      extentOf,
    );
  }

  const bbox = computeGroupBounds(
    comp,
    allNodeIds,
    pairIds,
    routedBuses.busIds,
    ctx.doc,
    nodePositions,
    ctx.positions.pairShapes,
    ctx.positions.busPoints,
    ctx.contourBoxes,
    extentOf,
  );
  return { itemIds: comp, allNodeIds, pairIds, busIds: routedBuses.busIds, bbox };
}
