/*
 * Pure geometric, box, scope, and contour-expansion helpers for `incremental.ts`.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { Point, ScgDocument, ScgElement, ScgPair } from '../../core/model.ts';
import { pointInPolygon } from '../geometry.ts';
import { nodeExtent } from './context.ts';
import type { Box, ExtentBox, LayoutSnapshot, PairShape } from './types.ts';

/** Mutable axis-aligned bounding box used while accumulating bounds. */
export interface MutableBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Creates an inverted empty mutable box. */
export function emptyMutableBox(): MutableBox {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

/** Expands `box` to cover `(x, y)` inflated by `(padX, padY)`. */
export function expandBox(box: MutableBox, x: number, y: number, padX = 0, padY = 0): void {
  if (x - padX < box.minX) box.minX = x - padX;
  if (x + padX > box.maxX) box.maxX = x + padX;
  if (y - padY < box.minY) box.minY = y - padY;
  if (y + padY > box.maxY) box.maxY = y + padY;
}

/** Expands `target` to cover `other`. */
export function mergeBox(target: MutableBox, other: Box): void {
  if (other.minX < target.minX) target.minX = other.minX;
  if (other.minY < target.minY) target.minY = other.minY;
  if (other.maxX > target.maxX) target.maxX = other.maxX;
  if (other.maxY > target.maxY) target.maxY = other.maxY;
}

/** Axis-aligned bounding box of a node centered at `pos` with extent `ext`. */
export function boxAt(pos: Point, ext: ExtentBox): Box {
  return {
    minX: pos.x - ext.left,
    maxX: pos.x + ext.right,
    minY: pos.y - ext.top,
    maxY: pos.y + ext.bottom,
  };
}

/** Translates `box` by `(dx, dy)`. */
export function shiftBox(box: Box, dx: number, dy: number): Box {
  return {
    minX: box.minX + dx,
    maxX: box.maxX + dx,
    minY: box.minY + dy,
    maxY: box.maxY + dy,
  };
}

/** True if `a` and `b` overlap after inflating `a` by `(padX, padY)`. */
export function boxesOverlap(a: Box, b: Box, padX = 8, padY = 8): boolean {
  return !(a.maxX + padX < b.minX || a.minX - padX > b.maxX || a.maxY + padY < b.minY || a.minY - padY > b.maxY);
}

/** True if `candidate` overlaps any box in `placed`. */
export function overlapsAny(candidate: Box, placed: readonly Box[], padX = 8, padY = 8): boolean {
  for (const other of placed) {
    if (boxesOverlap(candidate, other, padX, padY)) return true;
  }
  return false;
}

/** Bounding box of a point list (or degenerate zero box if empty). */
export function pointsBox(points: readonly Point[]): Box {
  const box = emptyMutableBox();
  for (const p of points) expandBox(box, p.x, p.y);
  return Number.isFinite(box.minX) ? box : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

/** Replaces non-finite point coordinates with `(0, 0)` so `NaN`/`Infinity` never corrupt layout math (LA-C2). */
export function sanitizePoint(p: Point): Point {
  return { x: Number.isFinite(p.x) ? p.x : 0, y: Number.isFinite(p.y) ? p.y : 0 };
}

/** Sanitizes a point list, substituting `fallback` when too short or containing non-finite points (LA-C2). */
export function sanitizePoints(points: readonly Point[], minLen: number, fallback: readonly Point[]): Point[] {
  const finite = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)).map((p) => ({ x: p.x, y: p.y }));
  if (finite.length < minLen) return fallback.map((p) => ({ x: p.x, y: p.y }));
  return finite;
}

/** Clamps a non-finite or negative attachment dot to `0` (LA-C2). */
export function sanitizeDot(dot: number): number {
  return Number.isFinite(dot) && dot >= 0 ? dot : 0;
}

/**
 * Automatically includes the owner node of every pinned `ScgBus` in the effective `pinnedIds`
 * so neither a pinned bus nor pairs attached to it drift away from its owner (LA-C4).
 */
export function expandPinnedIdsForBuses(doc: ScgDocument, rawPinnedIds: ReadonlySet<string>): ReadonlySet<string> {
  let effective: Set<string> | null = null;
  for (const id of rawPinnedIds) {
    const el = doc.elements.get(id);
    if (el?.kind === 'bus' && doc.elements.has(el.ownerId) && !rawPinnedIds.has(el.ownerId)) {
      if (effective === null) effective = new Set(rawPinnedIds);
      effective.add(el.ownerId);
    }
  }
  return effective ?? rawPinnedIds;
}

/** Clones all current element coordinates/shapes from `doc` into a fresh `LayoutSnapshot` (sanitizing unpinned `NaN`s). */
export function captureInitialSnapshot(doc: ScgDocument, pinnedIds?: ReadonlySet<string>): LayoutSnapshot {
  const nodePositions = new Map<string, Point>();
  const pairShapes = new Map<string, PairShape>();
  const busPoints = new Map<string, Point[]>();
  const contourPoints = new Map<string, Point[]>();

  for (const el of doc.elements.values()) {
    const isPinned = pinnedIds?.has(el.id) ?? false;
    if (el.kind === 'node') {
      nodePositions.set(el.id, isPinned ? { x: el.pos.x, y: el.pos.y } : sanitizePoint(el.pos));
    } else if (el.kind === 'pair') {
      pairShapes.set(el.id, {
        points: isPinned
          ? el.points.map((p) => ({ x: p.x, y: p.y }))
          : el.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)).map((p) => ({ x: p.x, y: p.y })),
        beginDot: isPinned ? el.beginDot : sanitizeDot(el.beginDot),
        endDot: isPinned ? el.endDot : sanitizeDot(el.endDot),
      });
    } else if (el.kind === 'bus') {
      busPoints.set(
        el.id,
        isPinned
          ? el.points.map((p) => ({ x: p.x, y: p.y }))
          : sanitizePoints(el.points, 2, [
              { x: 0, y: 0 },
              { x: 0, y: 56 },
            ]),
      );
    } else {
      contourPoints.set(
        el.id,
        isPinned
          ? el.points.map((p) => ({ x: p.x, y: p.y }))
          : sanitizePoints(el.points, 3, [
              { x: 0, y: 0 },
              { x: 160, y: 0 },
              { x: 160, y: 100 },
              { x: 0, y: 100 },
            ]),
      );
    }
  }
  return { nodePositions, pairShapes, busPoints, contourPoints };
}

/** Computes cycle-safe effective contour parents for every element in `doc`. */
export function buildEffectiveParents(doc: ScgDocument): Map<string, string> {
  const contourIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour') contourIds.add(el.id);
  }
  const effectiveParent = new Map<string, string>();
  for (const el of doc.elements.values()) {
    let parentId = el.parentId;
    if (parentId !== NO_PARENT && !contourIds.has(parentId)) parentId = NO_PARENT;
    if (el.kind === 'contour' && parentId !== NO_PARENT) {
      const seen = new Set<string>([el.id]);
      let cur = parentId;
      while (cur !== NO_PARENT) {
        if (seen.has(cur)) {
          parentId = NO_PARENT;
          break;
        }
        seen.add(cur);
        const pEl = doc.elements.get(cur);
        cur = pEl?.kind === 'contour' && contourIds.has(pEl.parentId) ? pEl.parentId : NO_PARENT;
      }
    }
    effectiveParent.set(el.id, parentId);
  }
  return effectiveParent;
}

/** Returns the scene anchor point of `id` read purely from `snapshot` (cycle-safe for pairs). */
export function snapshotAnchorPointOf(
  doc: ScgDocument,
  id: string,
  snapshot: LayoutSnapshot,
  visited = new Set<string>(),
): Point | undefined {
  if (visited.has(id)) return undefined;
  visited.add(id);
  const el = doc.elements.get(id);
  if (el === undefined) return undefined;
  if (el.kind === 'node') return snapshot.nodePositions.get(id) ?? el.pos;
  if (el.kind === 'bus' || el.kind === 'contour') {
    const pts =
      el.kind === 'bus' ? (snapshot.busPoints.get(id) ?? el.points) : (snapshot.contourPoints.get(id) ?? el.points);
    if (pts.length === 0) return undefined;
    let sx = 0;
    let sy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / pts.length, y: sy / pts.length };
  }
  const shape = snapshot.pairShapes.get(id);
  const pts = shape?.points ?? el.points;
  if (pts.length > 0) return pts[Math.floor(pts.length / 2)];
  const a = snapshotAnchorPointOf(doc, el.beginId, snapshot, visited);
  const b = snapshotAnchorPointOf(doc, el.endId, snapshot, visited);
  if (a === undefined || b === undefined) return a ?? b;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** Bounding box of all pinned elements read purely from `snapshot`. */
export function computePinnedBounds(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  snapshot: LayoutSnapshot,
  resolveLabel: (el: ScgElement) => string,
): Box {
  const box = emptyMutableBox();
  for (const id of pinnedIds) {
    const el = doc.elements.get(id);
    if (el === undefined) continue;
    if (el.kind === 'node') {
      const pos = snapshot.nodePositions.get(id) ?? el.pos;
      mergeBox(box, boxAt(pos, nodeExtent(el, resolveLabel)));
    } else if (el.kind === 'contour') {
      for (const p of snapshot.contourPoints.get(id) ?? el.points) expandBox(box, p.x, p.y);
    } else if (el.kind === 'bus') {
      for (const p of snapshot.busPoints.get(id) ?? el.points) expandBox(box, p.x, p.y, 8, 8);
    } else if (el.kind === 'pair') {
      for (const p of snapshot.pairShapes.get(id)?.points ?? el.points) expandBox(box, p.x, p.y, 8, 8);
    }
  }
  return Number.isFinite(box.minX) ? box : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

/** Bounding box of a laid-out temporary document snapshot using accurate node extents. */
export function computeTempSnapshotBounds(
  tempDoc: ScgDocument,
  snap: LayoutSnapshot,
  resolveTempLabel: (el: ScgElement) => string,
): Box {
  const box = emptyMutableBox();
  for (const el of tempDoc.elements.values()) {
    if (el.kind === 'node') {
      const pos = snap.nodePositions.get(el.id) ?? el.pos;
      mergeBox(box, boxAt(pos, nodeExtent(el, resolveTempLabel)));
    } else if (el.kind === 'contour') {
      for (const p of snap.contourPoints.get(el.id) ?? el.points) expandBox(box, p.x, p.y);
    } else if (el.kind === 'bus') {
      for (const p of snap.busPoints.get(el.id) ?? el.points) expandBox(box, p.x, p.y, 8, 8);
    } else if (el.kind === 'pair') {
      for (const p of snap.pairShapes.get(el.id)?.points ?? el.points) expandBox(box, p.x, p.y, 12, 12);
    }
  }
  return Number.isFinite(box.minX) ? box : { minX: 0, minY: 0, maxX: 120, maxY: 80 };
}

/** Returns `true` when `pts` is a 4-vertex axis-aligned rectangle matching `box`. */
function isAxisAlignedRect(pts: readonly Point[], box: Box): boolean {
  if (pts.length !== 4) return false;
  const eps = 1e-3;
  for (const p of pts) {
    const onX = Math.abs(p.x - box.minX) <= eps || Math.abs(p.x - box.maxX) <= eps;
    const onY = Math.abs(p.y - box.minY) <= eps || Math.abs(p.y - box.maxY) <= eps;
    if (!onX || !onY) return false;
  }
  return true;
}

/** Expands a contour polygon from `curBox` to cover `unionBox`, keeping all `requiredPoints` inside. */
export function expandContourPolygon(
  curPts: readonly Point[],
  curBox: Box,
  unionBox: Box,
  requiredPoints: readonly Point[],
): Point[] {
  const rectPts: Point[] = [
    { x: unionBox.minX, y: unionBox.minY },
    { x: unionBox.maxX, y: unionBox.minY },
    { x: unionBox.maxX, y: unionBox.maxY },
    { x: unionBox.minX, y: unionBox.maxY },
  ];
  if (curPts.length < 3 || isAxisAlignedRect(curPts, curBox)) return rectPts;

  const curW = Math.max(1, curBox.maxX - curBox.minX);
  const curH = Math.max(1, curBox.maxY - curBox.minY);
  const nextW = unionBox.maxX - unionBox.minX;
  const nextH = unionBox.maxY - unionBox.minY;
  const scaled = curPts.map((p) => ({
    x: unionBox.minX + ((p.x - curBox.minX) / curW) * nextW,
    y: unionBox.minY + ((p.y - curBox.minY) / curH) * nextH,
  }));
  for (const pt of requiredPoints) {
    if (!pointInPolygon(scaled, pt)) return rectPts;
  }
  return scaled;
}

/** Builds an incident-pairs map resolving bus endpoints to their owner node id. */
export function buildIncidentPairsMap(doc: ScgDocument, busOwner: ReadonlyMap<string, string>): Map<string, ScgPair[]> {
  const map = new Map<string, ScgPair[]>();
  const add = (key: string, pair: ScgPair): void => {
    let list = map.get(key);
    if (list === undefined) {
      list = [];
      map.set(key, list);
    }
    list.push(pair);
  };
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const b = busOwner.get(el.beginId) ?? el.beginId;
    const e = busOwner.get(el.endId) ?? el.endId;
    add(b, el);
    if (e !== b) add(e, el);
  }
  return map;
}

/** Nesting depth of an element in `effectiveParent` (`0` for root elements). */
export function scopeDepth(id: string, effectiveParent: ReadonlyMap<string, string>): number {
  let depth = 0;
  let cur = effectiveParent.get(id) ?? NO_PARENT;
  while (cur !== NO_PARENT) {
    depth++;
    cur = effectiveParent.get(cur) ?? NO_PARENT;
  }
  return depth;
}

/** Builds collision obstacle boxes for `scopeContourId` (all placed nodes plus non-ancestor contours). */
export function obstaclesForScope(
  placedNodeBoxes: readonly Box[],
  placedContourBoxes: ReadonlyMap<string, Box>,
  effectiveParent: ReadonlyMap<string, string>,
  scopeContourId: string,
): Box[] {
  const excludedContours = new Set<string>();
  let cur = scopeContourId;
  while (cur !== NO_PARENT) {
    excludedContours.add(cur);
    cur = effectiveParent.get(cur) ?? NO_PARENT;
  }
  const boxes: Box[] = [...placedNodeBoxes];
  for (const [cid, box] of placedContourBoxes) {
    if (!excludedContours.has(cid)) boxes.push(box);
  }
  return boxes;
}

/**
 * Ensures unpinned pairs attached to other pairs receive a valid midpoint dot (`0.5`) when still `0`,
 * and distributes unpinned pairs with `dot === 0` along any `ScgBus` (including pinned buses — LA-M1).
 */
export function initUnpinnedPairDots(doc: ScgDocument, pinnedIds: ReadonlySet<string>, snapshot: LayoutSnapshot): void {
  const pendingByBus = new Map<string, { readonly pairId: string; readonly side: 'begin' | 'end' }[]>();
  const usedDotsByBus = new Map<string, number[]>();

  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const shape = snapshot.pairShapes.get(el.id);
    if (shape === undefined) continue;

    const beginEl = doc.elements.get(el.beginId);
    const endEl = doc.elements.get(el.endId);

    if (beginEl?.kind === 'bus') {
      if (shape.beginDot > 0) {
        let used = usedDotsByBus.get(beginEl.id);
        if (used === undefined) {
          used = [];
          usedDotsByBus.set(beginEl.id, used);
        }
        used.push(shape.beginDot);
      } else if (!pinnedIds.has(el.id)) {
        let list = pendingByBus.get(beginEl.id);
        if (list === undefined) {
          list = [];
          pendingByBus.set(beginEl.id, list);
        }
        list.push({ pairId: el.id, side: 'begin' });
      }
    }
    if (endEl?.kind === 'bus') {
      if (shape.endDot > 0) {
        let used = usedDotsByBus.get(endEl.id);
        if (used === undefined) {
          used = [];
          usedDotsByBus.set(endEl.id, used);
        }
        used.push(shape.endDot);
      } else if (!pinnedIds.has(el.id)) {
        let list = pendingByBus.get(endEl.id);
        if (list === undefined) {
          list = [];
          pendingByBus.set(endEl.id, list);
        }
        list.push({ pairId: el.id, side: 'end' });
      }
    }

    if (pinnedIds.has(el.id)) continue;
    if (shape.endDot === 0 && endEl?.kind === 'pair') {
      shape.endDot = 0.5;
    }
    if (shape.beginDot === 0 && beginEl?.kind === 'pair') {
      shape.beginDot = 0.5;
    }
  }

  for (const [busId, pending] of pendingByBus) {
    const bus = doc.elements.get(busId);
    if (bus?.kind !== 'bus') continue;
    const pts = snapshot.busPoints.get(busId) ?? bus.points;
    const segCount = Math.max(1, pts.length - 1);
    const used = (usedDotsByBus.get(busId) ?? [])
      .filter((d) => Number.isFinite(d) && d > 0 && d < segCount)
      .sort((a, b) => a - b);

    if (used.length === 0) {
      for (let i = 0; i < pending.length; i++) {
        const entry = pending[i]!;
        const shape = snapshot.pairShapes.get(entry.pairId);
        if (shape === undefined) continue;
        const dot = ((i + 1) / (pending.length + 1)) * segCount;
        if (entry.side === 'begin') shape.beginDot = dot;
        else shape.endDot = dot;
      }
      continue;
    }

    // Partition `(0, segCount)` by existing dots and greedily place each new dot in the widest free gap.
    const intervals: { start: number; end: number }[] = [];
    let prev = 0;
    for (const d of used) {
      if (d > prev + 1e-6) intervals.push({ start: prev, end: d });
      prev = Math.max(prev, d);
    }
    if (segCount > prev + 1e-6) intervals.push({ start: prev, end: segCount });
    if (intervals.length === 0) intervals.push({ start: 0, end: segCount });

    for (const entry of pending) {
      let bestIdx = 0;
      let bestSpan = -1;
      for (let i = 0; i < intervals.length; i++) {
        const span = intervals[i]!.end - intervals[i]!.start;
        if (span > bestSpan) {
          bestSpan = span;
          bestIdx = i;
        }
      }
      const chosen = intervals[bestIdx]!;
      const mid = (chosen.start + chosen.end) / 2;
      intervals.splice(bestIdx, 1, { start: chosen.start, end: mid }, { start: mid, end: chosen.end });
      const shape = snapshot.pairShapes.get(entry.pairId);
      if (shape === undefined) continue;
      if (entry.side === 'begin') shape.beginDot = mid;
      else shape.endDot = mid;
    }
  }
}
