/*
 * Bounding boxes and edge-aware 2D collision-free satellite & link-tag placement:
 * evaluates candidate sides and attachment points along routed polylines while penalizing
 * node overlaps, primary-edge intersections, and satellite arrow crossings.
 */

import type { Point, ScgDocument, ScgElement, ScgNode } from '../../core/model.ts';
import { estimateLinkBox } from '../geometry.ts';
import type { Box, ExtentBox, LinkTag, PairShape } from './types.ts';

interface BoxRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface TaggedSegment {
  readonly pairId: string;
  readonly a: Point;
  readonly b: Point;
}

interface ArrowSegment {
  readonly a: Point;
  readonly b: Point;
}

/** Descriptor for a role/non-role attribute satellite node to place along a host pair polyline. */
export interface SatelliteTarget {
  readonly node: ScgNode;
  readonly attrPairId: string;
  readonly hostPairId: string;
  readonly polyline: readonly Point[];
  readonly segIndex: number;
  readonly siblingIndex: number;
}

const SAT_MARGIN_X = 6;
const SAT_MARGIN_Y = 5;
const TIER_DISTANCES = [40, 72, 104, 136] as const;

/** Samples point, unit tangent `(ux, uy)`, and KBE `dot` offset at fraction `t` along segment `segIndex`. */
export function sampleSegment(
  polyline: readonly Point[],
  segIndex: number,
  t: number,
): { readonly point: Point; readonly ux: number; readonly uy: number; readonly dot: number } {
  if (polyline.length < 2) {
    const p = polyline[0] ?? { x: 0, y: 0 };
    return { point: { x: p.x, y: p.y }, ux: 1, uy: 0, dot: 0.5 };
  }
  const seg = Math.max(0, Math.min(polyline.length - 2, segIndex));
  const a = polyline[seg]!;
  const b = polyline[seg + 1]!;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  return { point: { x: a.x + dx * t, y: a.y + dy * t }, ux: dx / len, uy: dy / len, dot: seg + t };
}

function boxesOverlap(a: BoxRect, b: BoxRect, padX: number, padY: number): boolean {
  return !(a.maxX + padX < b.minX || a.minX - padX > b.maxX || a.maxY + padY < b.minY || a.minY - padY > b.maxY);
}

function makeBox(pos: Point, ext: ExtentBox): BoxRect {
  return { minX: pos.x - ext.left, maxX: pos.x + ext.right, minY: pos.y - ext.top, maxY: pos.y + ext.bottom };
}

function findFreeBox(box: BoxRect, placed: readonly BoxRect[]): BoxRect | undefined {
  return placed.find((other) => boxesOverlap(box, other, SAT_MARGIN_X, SAT_MARGIN_Y));
}

/** True when open segments `a1-a2` and `b1-b2` strictly cross away from their endpoints. */
export function segmentsStrictlyIntersect(a1: Point, a2: Point, b1: Point, b2: Point): boolean {
  const dax = a2.x - a1.x;
  const day = a2.y - a1.y;
  const dbx = b2.x - b1.x;
  const dby = b2.y - b1.y;
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-6) return false;
  const dx = b1.x - a1.x;
  const dy = b1.y - a1.y;
  const t = (dx * dby - dy * dbx) / denom;
  const u = (dx * day - dy * dax) / denom;
  if (t <= 0.03 || t >= 0.97 || u <= 0.03 || u >= 0.97) return false;
  const ix = a1.x + t * dax;
  const iy = a1.y + t * day;
  if (Math.hypot(ix - a1.x, iy - a1.y) < 2 || Math.hypot(ix - a2.x, iy - a2.y) < 2) return false;
  if (Math.hypot(ix - b1.x, iy - b1.y) < 2 || Math.hypot(ix - b2.x, iy - b2.y) < 2) return false;
  return true;
}

/** True when segment `a-b` intersects an axis-aligned `box` inflated by `pad` scene units. */
export function boxIntersectsSegment(box: BoxRect, a: Point, b: Point, pad = 2): boolean {
  const minX = box.minX - pad;
  const maxX = box.maxX + pad;
  const minY = box.minY - pad;
  const maxY = box.maxY + pad;
  if (
    Math.max(a.x, b.x) < minX ||
    Math.min(a.x, b.x) > maxX ||
    Math.max(a.y, b.y) < minY ||
    Math.min(a.y, b.y) > maxY
  ) {
    return false;
  }
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, a.x - minX) && clip(dx, maxX - a.x) && clip(-dy, a.y - minY) && clip(dy, maxY - a.y) && t0 <= t1;
}

function buildPrimarySegments(primaryPolylines: ReadonlyMap<string, readonly Point[]>): TaggedSegment[] {
  const segs: TaggedSegment[] = [];
  for (const [pairId, poly] of primaryPolylines) {
    for (let i = 0; i < poly.length - 1; i++) {
      segs.push({ pairId, a: poly[i]!, b: poly[i + 1]! });
    }
  }
  return segs;
}

function buildFixedBoxes(
  primaryIds: readonly string[],
  fixedNodeIds: readonly string[],
  doc: ScgDocument,
  nodePositions: ReadonlyMap<string, Point>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
): BoxRect[] {
  const placed: BoxRect[] = [];
  for (const id of primaryIds) {
    const cb = contourBoxes.get(id);
    if (cb !== undefined) placed.push({ ...cb });
  }
  const seen = new Set<string>();
  for (const id of fixedNodeIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const el = doc.elements.get(id);
    if (el?.kind !== 'node') continue;
    placed.push(makeBox(nodePositions.get(id) ?? el.pos, nodeExtent(el)));
  }
  return placed;
}

function scorePlacementCandidate(
  box: BoxRect,
  arrowFrom: Point,
  arrowTo: Point,
  hostPairId: string,
  placed: readonly BoxRect[],
  primarySegs: readonly TaggedSegment[],
  placedArrows: readonly ArrowSegment[],
  basePenalty: number,
): number {
  let score = basePenalty;
  for (const b of placed) {
    if (boxesOverlap(box, b, SAT_MARGIN_X, SAT_MARGIN_Y)) score += 10000;
  }
  for (const seg of primarySegs) {
    if (seg.pairId === hostPairId) continue;
    if (boxIntersectsSegment(box, seg.a, seg.b, 2)) score += 500;
    if (segmentsStrictlyIntersect(arrowFrom, arrowTo, seg.a, seg.b)) score += 120;
  }
  for (const prev of placedArrows) {
    if (segmentsStrictlyIntersect(arrowFrom, arrowTo, prev.a, prev.b)) score += 70;
  }
  return score;
}

/** Places link language tags around their link cards picking the lowest-collision side. */
export function placeLinkTags2D(
  comp: readonly string[],
  linkTagsByLinkId: ReadonlyMap<string, readonly LinkTag[]>,
  primaryIds: readonly string[],
  fixedNodeIds: readonly string[],
  primaryPolylines: ReadonlyMap<string, readonly Point[]>,
  doc: ScgDocument,
  nodePositions: Map<string, Point>,
  pairShapes: Map<string, PairShape>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
  allNodeIds: string[],
  pairIds: string[],
): void {
  const hasAny = comp.some((id) => (linkTagsByLinkId.get(id)?.length ?? 0) > 0);
  if (!hasAny) return;

  const placed = buildFixedBoxes(primaryIds, fixedNodeIds, doc, nodePositions, contourBoxes, nodeExtent);
  const primarySegs = buildPrimarySegments(primaryPolylines);
  const placedArrows: ArrowSegment[] = [];

  for (const id of comp) {
    const tags = linkTagsByLinkId.get(id);
    const hostEl = doc.elements.get(id);
    if (tags === undefined || tags.length === 0 || hostEl?.kind !== 'node') continue;
    const hostPos = nodePositions.get(id) ?? { x: 0, y: 0 };
    const linkBox = estimateLinkBox(hostEl);
    const offsetStart = -((tags.length - 1) * 32) / 2;

    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i]!;
      const ext = nodeExtent(tag.node);
      const laneOffset = offsetStart + i * 32;
      const sideCandidates: { pos: Point; penalty: number }[] = [
        { pos: { x: hostPos.x + linkBox.width / 2 + 44, y: hostPos.y + laneOffset }, penalty: 0 },
        { pos: { x: hostPos.x + laneOffset, y: hostPos.y + linkBox.height / 2 + 34 }, penalty: 4 },
        { pos: { x: hostPos.x + laneOffset, y: hostPos.y - linkBox.height / 2 - 34 }, penalty: 8 },
        { pos: { x: hostPos.x - linkBox.width / 2 - 44 - ext.right, y: hostPos.y + laneOffset }, penalty: 14 },
      ];

      let best = sideCandidates[0]!;
      let bestScore = Infinity;
      let bestBox = makeBox(best.pos, ext);
      for (const cand of sideCandidates) {
        const box = makeBox(cand.pos, ext);
        const s = scorePlacementCandidate(box, cand.pos, hostPos, '', placed, primarySegs, placedArrows, cand.penalty);
        if (s < bestScore) {
          bestScore = s;
          best = cand;
          bestBox = box;
          if (s < 40) break;
        }
      }

      nodePositions.set(tag.node.id, best.pos);
      pairShapes.set(tag.pair.id, { points: [], beginDot: 0, endDot: 0 });
      allNodeIds.push(tag.node.id);
      pairIds.push(tag.pair.id);
      placed.push(bestBox);
      placedArrows.push({ a: best.pos, b: hostPos });
    }
  }
}

/** Places edge-attribute satellites without overlapping nodes, links, primary edges, or sibling arrows. */
export function placeAndResolveSatellites(
  targets: readonly SatelliteTarget[],
  primaryIds: readonly string[],
  fixedNodeIds: readonly string[],
  primaryPolylines: ReadonlyMap<string, readonly Point[]>,
  doc: ScgDocument,
  nodePositions: Map<string, Point>,
  pairShapes: Map<string, PairShape>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
): void {
  if (targets.length === 0) return;

  const placed = buildFixedBoxes(primaryIds, fixedNodeIds, doc, nodePositions, contourBoxes, nodeExtent);
  const primarySegs = buildPrimarySegments(primaryPolylines);
  const placedArrows: ArrowSegment[] = [];

  for (const target of targets) {
    const ext = nodeExtent(target.node);
    const tList = target.siblingIndex === 0 ? [0.5, 0.35, 0.65, 0.25, 0.75] : [0.35, 0.65, 0.5, 0.25, 0.75];

    let bestPos: Point = { x: 0, y: 0 };
    let bestDot = target.segIndex + 0.5;
    let bestAttach: Point = { x: 0, y: 0 };
    let bestBox: BoxRect = makeBox(bestPos, ext);
    let bestScore = Infinity;

    for (const distance of TIER_DISTANCES) {
      for (const side of [1, -1] as const) {
        for (const t of tList) {
          const sample = sampleSegment(target.polyline, target.segIndex, t);
          let nx = -sample.uy;
          let ny = sample.ux;
          if (ny > 0 || (Math.abs(ny) < 1e-6 && nx > 0)) {
            nx = -nx;
            ny = -ny;
          }
          const pos: Point = { x: sample.point.x + nx * distance * side, y: sample.point.y + ny * distance * side };
          const box = makeBox(pos, ext);
          const s = scorePlacementCandidate(
            box,
            pos,
            sample.point,
            target.hostPairId,
            placed,
            primarySegs,
            placedArrows,
            distance * 0.05,
          );
          if (s < bestScore) {
            bestScore = s;
            bestPos = pos;
            bestDot = sample.dot;
            bestAttach = sample.point;
            bestBox = box;
            if (s < 50) break;
          }
        }
        if (bestScore < 50) break;
      }
      if (bestScore < 50) break;
    }

    if (bestScore >= 10000) {
      let curPos = { ...bestPos };
      let curBox = makeBox(curPos, ext);
      for (let step = 0; step < 8; step++) {
        const hit = findFreeBox(curBox, placed);
        if (hit === undefined) break;
        const escapes: Point[] = [
          { x: curPos.x, y: hit.minY - ext.bottom - SAT_MARGIN_Y - 3 },
          { x: curPos.x, y: hit.maxY + ext.top + SAT_MARGIN_Y + 3 },
          { x: hit.maxX + ext.left + SAT_MARGIN_X + 3, y: curPos.y },
          { x: hit.minX - ext.right - SAT_MARGIN_X - 3, y: curPos.y },
        ];
        let picked = escapes[0]!;
        let pickedDist = Infinity;
        for (const c of escapes) {
          const d = Math.hypot(c.x - bestPos.x, c.y - bestPos.y);
          if (findFreeBox(makeBox(c, ext), placed) === undefined && d < pickedDist) {
            picked = c;
            pickedDist = d;
          }
        }
        curPos = picked;
        curBox = makeBox(curPos, ext);
      }
      bestPos = curPos;
      bestBox = curBox;
    }

    nodePositions.set(target.node.id, bestPos);
    const existingShape = pairShapes.get(target.attrPairId);
    if (existingShape !== undefined) existingShape.endDot = bestDot;
    else pairShapes.set(target.attrPairId, { points: [], beginDot: 0, endDot: bestDot });
    placed.push(bestBox);
    placedArrows.push({ a: bestPos, b: bestAttach });
  }
}

/** Computes the axis-aligned bounding box of a laid-out connected component (nodes, links, buses, pairs, contours). */
export function computeGroupBounds(
  primaryIds: readonly string[],
  nodeIds: readonly string[],
  pairIds: readonly string[],
  busIds: readonly string[],
  doc: ScgDocument,
  nodePositions: ReadonlyMap<string, Point>,
  pairShapes: ReadonlyMap<string, PairShape>,
  busPoints: ReadonlyMap<string, readonly Point[]>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const id of primaryIds) {
    const cb = contourBoxes.get(id);
    if (cb !== undefined) {
      minX = Math.min(minX, cb.minX);
      minY = Math.min(minY, cb.minY);
      maxX = Math.max(maxX, cb.maxX);
      maxY = Math.max(maxY, cb.maxY);
    }
  }
  for (const id of nodeIds) {
    const el: ScgElement | undefined = doc.elements.get(id);
    if (el?.kind !== 'node') continue;
    const p = nodePositions.get(id) ?? el.pos;
    const ext = nodeExtent(el);
    minX = Math.min(minX, p.x - ext.left);
    maxX = Math.max(maxX, p.x + ext.right);
    minY = Math.min(minY, p.y - ext.top);
    maxY = Math.max(maxY, p.y + ext.bottom);
  }
  for (const pid of pairIds) {
    const shape = pairShapes.get(pid);
    if (shape === undefined) continue;
    for (const pt of shape.points) {
      minX = Math.min(minX, pt.x - 16);
      maxX = Math.max(maxX, pt.x + 16);
      minY = Math.min(minY, pt.y - 16);
      maxY = Math.max(maxY, pt.y + 16);
    }
  }
  for (const bid of busIds) {
    const pts = busPoints.get(bid);
    if (pts === undefined) continue;
    for (const pt of pts) {
      minX = Math.min(minX, pt.x - 10);
      maxX = Math.max(maxX, pt.x + 10);
      minY = Math.min(minY, pt.y - 10);
      maxY = Math.max(maxY, pt.y + 10);
    }
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 60, maxY: 40 };
  return { minX, minY, maxX, maxY };
}
