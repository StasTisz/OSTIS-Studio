/*
 * Bounding boxes and 2D collision-free satellite placement: evaluates multiple sides and
 * attachment offsets along routed edge polylines using exact node/link extents.
 */

import type { Point, ScgDocument, ScgElement, ScgNode } from '../../core/model.ts';
import type { Box, ExtentBox, PairShape } from './types.ts';

interface BoxRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SatelliteTarget {
  readonly node: ScgNode;
  readonly attrPairId: string;
  readonly polyline: readonly Point[];
  readonly segIndex: number;
  readonly siblingIndex: number;
}

const SAT_MARGIN_X = 6;
const SAT_MARGIN_Y = 5;
const TIER_DISTANCES = [40, 72, 104, 136] as const;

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
  return {
    point: { x: a.x + dx * t, y: a.y + dy * t },
    ux: dx / len,
    uy: dy / len,
    dot: seg + t,
  };
}

function boxesOverlap(a: BoxRect, b: BoxRect, padX: number, padY: number): boolean {
  return !(a.maxX + padX < b.minX || a.minX - padX > b.maxX || a.maxY + padY < b.minY || a.minY - padY > b.maxY);
}

function overlapArea(a: BoxRect, b: BoxRect, padX: number, padY: number): number {
  const ox = Math.min(a.maxX + padX, b.maxX) - Math.max(a.minX - padX, b.minX);
  const oy = Math.min(a.maxY + padY, b.maxY) - Math.max(a.minY - padY, b.minY);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

function makeBox(pos: Point, ext: ExtentBox): BoxRect {
  return {
    minX: pos.x - ext.left,
    maxX: pos.x + ext.right,
    minY: pos.y - ext.top,
    maxY: pos.y + ext.bottom,
  };
}

function findFreeBox(box: BoxRect, placed: readonly BoxRect[]): BoxRect | undefined {
  return placed.find((other) => boxesOverlap(box, other, SAT_MARGIN_X, SAT_MARGIN_Y));
}

function totalOverlapScore(box: BoxRect, placed: readonly BoxRect[]): number {
  let score = 0;
  for (const other of placed) score += overlapArea(box, other, SAT_MARGIN_X, SAT_MARGIN_Y);
  return score;
}

/**
 * Places and resolves overlaps for edge-attribute satellites across 2D candidate slots
 * (both normals, multiple points `t` along the polyline, and expanding distance tiers),
 * respecting exact node and visible `sc-link` extents.
 */
export function placeAndResolveSatellites(
  targets: readonly SatelliteTarget[],
  primaryIds: readonly string[],
  fixedNodeIds: readonly string[],
  doc: ScgDocument,
  nodePositions: Map<string, Point>,
  pairShapes: Map<string, PairShape>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
): void {
  if (targets.length === 0) return;

  const placed: BoxRect[] = [];
  for (const id of primaryIds) {
    const cb = contourBoxes.get(id);
    if (cb !== undefined) placed.push({ ...cb });
  }
  const seenFixed = new Set<string>();
  for (const id of fixedNodeIds) {
    if (seenFixed.has(id)) continue;
    seenFixed.add(id);
    const el = doc.elements.get(id);
    if (el?.kind !== 'node') continue;
    const pos = nodePositions.get(id) ?? el.pos;
    placed.push(makeBox(pos, nodeExtent(el)));
  }

  for (const target of targets) {
    const ext = nodeExtent(target.node);
    const tList = target.siblingIndex === 0 ? [0.5, 0.35, 0.65, 0.25, 0.75] : [0.35, 0.65, 0.5, 0.25, 0.75];

    let chosenPos: Point | null = null;
    let chosenDot = target.segIndex + 0.5;
    let chosenBox: BoxRect | null = null;
    let bestOverlapPos: Point = { x: 0, y: 0 };
    let bestOverlapDot = target.segIndex + 0.5;
    let bestOverlapScore = Infinity;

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
          const pos: Point = {
            x: sample.point.x + nx * distance * side,
            y: sample.point.y + ny * distance * side,
          };
          const box = makeBox(pos, ext);
          if (findFreeBox(box, placed) === undefined) {
            chosenPos = pos;
            chosenDot = sample.dot;
            chosenBox = box;
            break;
          }
          const score = totalOverlapScore(box, placed);
          if (score < bestOverlapScore) {
            bestOverlapScore = score;
            bestOverlapPos = pos;
            bestOverlapDot = sample.dot;
          }
        }
        if (chosenPos !== null) break;
      }
      if (chosenPos !== null) break;
    }

    // Extreme-density fallback: push outward from the worst blocker along cardinal axes.
    if (chosenPos === null || chosenBox === null) {
      let curPos = { ...bestOverlapPos };
      let curBox = makeBox(curPos, ext);
      for (let step = 0; step < 8; step++) {
        const hit = findFreeBox(curBox, placed);
        if (hit === undefined) break;
        const candidates: Point[] = [
          { x: curPos.x, y: hit.minY - ext.bottom - SAT_MARGIN_Y - 3 },
          { x: curPos.x, y: hit.maxY + ext.top + SAT_MARGIN_Y + 3 },
          { x: hit.maxX + ext.left + SAT_MARGIN_X + 3, y: curPos.y },
          { x: hit.minX - ext.right - SAT_MARGIN_X - 3, y: curPos.y },
        ];
        let picked = candidates[0]!;
        let pickedDist = Infinity;
        for (const c of candidates) {
          const d = Math.hypot(c.x - bestOverlapPos.x, c.y - bestOverlapPos.y);
          const cBox = makeBox(c, ext);
          if (findFreeBox(cBox, placed) === undefined && d < pickedDist) {
            picked = c;
            pickedDist = d;
          }
        }
        curPos = picked;
        curBox = makeBox(curPos, ext);
      }
      chosenPos = curPos;
      chosenDot = bestOverlapDot;
      chosenBox = curBox;
    }

    nodePositions.set(target.node.id, chosenPos);
    const existingShape = pairShapes.get(target.attrPairId);
    if (existingShape !== undefined) {
      existingShape.endDot = chosenDot;
    } else {
      pairShapes.set(target.attrPairId, { points: [], beginDot: 0, endDot: chosenDot });
    }
    placed.push(chosenBox);
  }
}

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
