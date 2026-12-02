/*
 * Per-component placement: Sugiyama centres, edge routing (self-loops and parallel-edge fans),
 * satellite positions, overlap relief and the component's local bounding box.
 */

import type { Point, ScgNode } from '../../core/model.ts';
import { estimateLinkBox } from '../geometry.ts';
import { addToList, nodeExtent, translateSubtree } from './context.ts';
import type { LayoutContext } from './types.ts';
import { layoutComponentSugiyama } from './sugiyama.ts';
import { computeGroupBounds, resolveSatelliteOverlaps } from './bounds.ts';
import type { EdgeSatellite, ExtentBox, LaidOutComponent, LinkTag, PrimaryEdge } from './types.ts';

const FALLBACK_EXTENT: ExtentBox = { left: 16, right: 16, top: 20, bottom: 16 };
const SELF_LOOP_MIN_HEIGHT = 48;
const SELF_LOOP_HALF_WIDTH = 28;
const PARALLEL_FAN_STEP = 34;
const SATELLITE_DISTANCE = 42;
const SATELLITE_TIER_STEP = 34;
const SATELLITE_SIDE_STEP = 48;

/** Midpoint, unit direction and end dot of a routed pair, used to place its attribute satellites. */
interface PairMidInfo {
  readonly mid: Point;
  readonly ux: number;
  readonly uy: number;
  readonly endDot: number;
}

function itemAnchorOf(ctx: LayoutContext, id: string): Point {
  const nodePos = ctx.positions.nodePositions.get(id);
  if (nodePos !== undefined) return nodePos;
  const contourBox = ctx.contourBoxes.get(id);
  if (contourBox !== undefined)
    return { x: (contourBox.minX + contourBox.maxX) / 2, y: (contourBox.minY + contourBox.maxY) / 2 };
  return { x: 0, y: 0 };
}

/** Routes self-loops as arcs above their item and parallel pairs as perpendicular fans. */
function routeEdges(
  ctx: LayoutContext,
  compEdges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
): Map<string, PairMidInfo> {
  const { pairShapes } = ctx.positions;
  const edgeGroups = new Map<string, PrimaryEdge[]>();
  for (const e of compEdges) {
    const key = e.from < e.to ? `${e.from}\0${e.to}` : `${e.to}\0${e.from}`;
    addToList(edgeGroups, key, e);
  }

  const pairMidInfo = new Map<string, PairMidInfo>();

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
        pairMidInfo.set(e.pairId, { mid: { x: center.x, y: loopY }, ux: 1, uy: 0, endDot: 1.5 });
      }
      continue;
    }

    // A single pair between two items: straight, its midpoint is the anchors' midpoint.
    if (group.length === 1) {
      const a = itemAnchorOf(ctx, first.from);
      const b = itemAnchorOf(ctx, first.to);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      pairShapes.set(first.pairId, { points: [], beginDot: 0, endDot: 0 });
      pairMidInfo.set(first.pairId, {
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        ux: dx / len,
        uy: dy / len,
        endDot: 0.5,
      });
      continue;
    }

    // Parallel pairs: canonical orientation from min-id to max-id so opposite pairs fan apart cleanly.
    const canonicalA = first.from < first.to ? itemAnchorOf(ctx, first.from) : itemAnchorOf(ctx, first.to);
    const canonicalB = first.from < first.to ? itemAnchorOf(ctx, first.to) : itemAnchorOf(ctx, first.from);
    const cdx = canonicalB.x - canonicalA.x;
    const cdy = canonicalB.y - canonicalA.y;
    const clen = Math.hypot(cdx, cdy) || 1;
    const cux = cdx / clen;
    const cuy = cdy / clen;
    const nx = -cuy;
    const ny = cux;
    const mx = (canonicalA.x + canonicalB.x) / 2;
    const my = (canonicalA.y + canonicalB.y) / 2;

    for (let i = 0; i < group.length; i++) {
      const e = group[i]!;
      const offset = (i - (group.length - 1) / 2) * PARALLEL_FAN_STEP;
      const bend = { x: mx + nx * offset, y: my + ny * offset };
      pairShapes.set(e.pairId, { points: [bend], beginDot: 0, endDot: 0 });
      const a = itemAnchorOf(ctx, e.from);
      const b = itemAnchorOf(ctx, e.to);
      const edx = b.x - a.x;
      const edy = b.y - a.y;
      const elen = Math.hypot(edx, edy) || 1;
      pairMidInfo.set(e.pairId, { mid: bend, ux: edx / elen, uy: edy / elen, endDot: 1.0 });
    }
  }

  return pairMidInfo;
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

/** Edge attributes sit beside the arc's midpoint, on its upper (or left) normal, in tiers of two. */
function placeEdgeSatellites(
  ctx: LayoutContext,
  compEdges: readonly PrimaryEdge[],
  edgeSatellitesByPair: ReadonlyMap<string, readonly EdgeSatellite[]>,
  pairMidInfo: ReadonlyMap<string, PairMidInfo>,
  allNodeIds: string[],
  pairIds: string[],
): ScgNode[] {
  const placed: ScgNode[] = [];
  for (const e of compEdges) {
    const satellites = edgeSatellitesByPair.get(e.pairId);
    if (satellites === undefined || satellites.length === 0) continue;
    const info = pairMidInfo.get(e.pairId);
    if (info === undefined) continue;
    let nx = -info.uy;
    let ny = info.ux;
    if (ny > 0 || (Math.abs(ny) < 1e-6 && nx > 0)) {
      nx = -nx;
      ny = -ny;
    }
    for (let i = 0; i < satellites.length; i++) {
      const satellite = satellites[i]!;
      const tier = Math.floor(i / 2);
      const sideOffset = (i % 2 === 0 ? 0 : 1) * SATELLITE_SIDE_STEP;
      const distance = SATELLITE_DISTANCE + tier * SATELLITE_TIER_STEP;
      ctx.positions.nodePositions.set(satellite.node.id, {
        x: info.mid.x + nx * distance + info.ux * sideOffset,
        y: info.mid.y + ny * distance + info.uy * sideOffset,
      });
      ctx.positions.pairShapes.set(satellite.attrPair.id, { points: [], beginDot: 0, endDot: info.endDot });
      allNodeIds.push(satellite.node.id);
      pairIds.push(satellite.attrPair.id);
      placed.push(satellite.node);
    }
  }
  return placed;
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

  const localCenters = layoutComponentSugiyama(comp, compEdges, extents, ctx.options.layerGapX, ctx.options.rowGapY);

  // Apply centre shifts for contours/nodes inside this component (before packing).
  for (const id of comp) {
    const target = localCenters.get(id) ?? { x: 0, y: 0 };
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

  const pairMidInfo = routeEdges(ctx, compEdges, extents);

  const allNodeIds: string[] = [];
  for (const id of comp) {
    if (ctx.doc.elements.get(id)?.kind === 'node') allNodeIds.push(id);
  }
  const pairIds = compEdges.map((e) => e.pairId);

  placeLinkTags(ctx, comp, linkTagsByLinkId, allNodeIds, pairIds);
  const placedSatellites = placeEdgeSatellites(ctx, compEdges, edgeSatellitesByPair, pairMidInfo, allNodeIds, pairIds);

  // Fast anti-overlap pass so stacked edge-attribute labels never collide with each other or nodes.
  if (placedSatellites.length > 0) {
    resolveSatelliteOverlaps(placedSatellites, comp, nodePositions, ctx.contourBoxes, nodeExtent);
  }

  const bbox = computeGroupBounds(
    comp,
    allNodeIds,
    pairIds,
    ctx.doc,
    nodePositions,
    ctx.positions.pairShapes,
    ctx.contourBoxes,
    nodeExtent,
  );
  return { itemIds: comp, allNodeIds, pairIds, bbox };
}
