/*
 * Pure-ES2023 SCg geometry primitives: KBE `dot` (`segmentIndex + t`) polyline math,
 * `crossNode` / `crossContour`, polygon math, contour depth, and contour hit testing.
 */

import { NO_PARENT } from '../core/document.ts';
import type { Point, ScgContour, ScgDocument, ScgNode } from '../core/model.ts';
import { isNotDefineNodeScType, isVarNodeScType } from '../core/types.ts';
import { estimateLinkBox, isVisibleLink, type LinkBox } from './linkBox.ts';

export * from './linkBox.ts';

/** Radius (scene px) of a circular constant SCg node. */
export const NODE_RADIUS = 10;
/** Half-size (scene px) of a square variable SCg node. */
export const NODE_VAR_HALF = 9;
/** Radius (scene px) of an unspecified (`not_define`) SCg node dot. */
export const NODE_NOT_DEFINE_RADIUS = 4;
/** Stroke thickness (scene px) of an `ScgBus` trunk. */
export const BUS_WIDTH = 5;
/** Maximum quadratic corner rounding radius (scene px) for contour polygons. */
export const CONTOUR_CORNER_RADIUS = 16;

/** Axis-aligned 2D bounding rectangle in scene coordinates. */
export interface Rect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function isFinitePoint(p: Point | undefined): p is Point {
  return p !== undefined && Number.isFinite(p.x) && Number.isFinite(p.y);
}

function lerpCoord(a: number, b: number, t: number): number {
  const diff = b - a;
  return Number.isFinite(diff) ? a + diff * t : a * (1 - t) + b * t;
}

function finiteUnitDir(from: Point, center: Point): { ux: number; uy: number } | null {
  if (!isFinitePoint(from) || !isFinitePoint(center)) return null;
  let dx = from.x - center.x;
  let dy = from.y - center.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    dx = from.x * 0.5 - center.x * 0.5;
    dy = from.y * 0.5 - center.y * 0.5;
  }
  let len = Math.hypot(dx, dy);
  if (!Number.isFinite(len)) {
    dx *= 0.5;
    dy *= 0.5;
    len = Math.hypot(dx, dy);
  }
  if (len === 0 || !Number.isFinite(len)) return null;
  return { ux: dx / len, uy: dy / len };
}

/**
 * Resolves a point on a polyline using KBE's `segmentIndex + t` encoding: the integer part
 * selects segment `[seg, seg + 1]`, and the fractional part interpolates within `[0, 1]`.
 */
export function pointOnPolyline(points: readonly Point[], dot: number): Point {
  const first = points[0];
  if (first === undefined) return { x: 0, y: 0 };
  if (points.length === 1) return { x: first.x, y: first.y };

  let seg: number;
  let t: number;
  if (dot === Infinity) {
    seg = points.length - 2;
    t = 1;
  } else if (!Number.isFinite(dot)) {
    seg = 0;
    t = 0;
  } else {
    seg = Math.floor(dot);
    t = dot - seg;
  }

  if (seg < 0) {
    seg = 0;
    t = 0;
  } else if (seg >= points.length - 1) {
    seg = points.length - 2;
    t = 1;
  }
  if (t < 0) t = 0;
  if (t > 1) t = 1;

  const a = points[seg];
  const b = points[seg + 1];
  if (a === undefined || b === undefined) return { x: first.x, y: first.y };
  return {
    x: lerpCoord(a.x, b.x, t),
    y: lerpCoord(a.y, b.y, t),
  };
}

/**
 * Finds the closest point on a polyline to `target` and encodes its position in KBE's
 * `segmentIndex + t` format.
 */
export function closestDotOnPolyline(
  points: readonly Point[],
  target: Point,
  closed = false,
): { dot: number; point: Point; distance: number } {
  const first = points[0];
  if (first === undefined || !isFinitePoint(target)) {
    const fallback = isFinitePoint(first) ? { x: first.x, y: first.y } : { x: 0, y: 0 };
    return { dot: 0, point: fallback, distance: Infinity };
  }
  if (points.length === 1) {
    if (!isFinitePoint(first)) return { dot: 0, point: { x: 0, y: 0 }, distance: Infinity };
    return {
      dot: 0,
      point: { x: first.x, y: first.y },
      distance: Math.hypot(target.x - first.x, target.y - first.y),
    };
  }

  let bestDist = Infinity;
  let bestDot = 0;
  let bestPoint: Point = isFinitePoint(first) ? { x: first.x, y: first.y } : { x: 0, y: 0 };
  let found = false;

  const segCount = closed ? points.length : points.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    if (!isFinitePoint(a) || !isFinitePoint(b)) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.hypot(dx, dy);
    let t = 0;
    if (segLen > 0) {
      if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(segLen)) {
        const ux = dx / segLen;
        const uy = dy / segLen;
        let tx = target.x - a.x;
        let ty = target.y - a.y;
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
          tx = target.x * 0.5 - a.x * 0.5;
          ty = target.y * 0.5 - a.y * 0.5;
          t = ((tx * ux + ty * uy) / segLen) * 2;
        } else {
          t = (tx * ux + ty * uy) / segLen;
        }
      } else {
        const sdx = b.x * 0.25 - a.x * 0.25;
        const sdy = b.y * 0.25 - a.y * 0.25;
        const sLen = Math.hypot(sdx, sdy);
        if (sLen > 0) {
          const ux = sdx / sLen;
          const uy = sdy / sLen;
          const stx = target.x * 0.25 - a.x * 0.25;
          const sty = target.y * 0.25 - a.y * 0.25;
          t = (stx * ux + sty * uy) / sLen;
        }
      }
      if (!Number.isFinite(t) || t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    const px = lerpCoord(a.x, b.x, t);
    const py = lerpCoord(a.y, b.y, t);
    const dist = Math.hypot(target.x - px, target.y - py);
    if (!found || dist < bestDist) {
      found = true;
      bestDist = dist;
      bestDot = i + t;
      bestPoint = { x: px, y: py };
    }
  }

  return found
    ? { dot: bestDot, point: bestPoint, distance: bestDist }
    : { dot: 0, point: { x: 0, y: 0 }, distance: Infinity };
}

/** Intersects a ray from `center` toward `from` with an axis-aligned box `[center ± halfW/halfH]`. */
export function rayRectIntersection(center: Point, from: Point, halfW: number, halfH: number): Point {
  const cx = Number.isFinite(center.x) ? center.x : 0;
  const cy = Number.isFinite(center.y) ? center.y : 0;
  const hw = Number.isFinite(halfW) && halfW >= 0 ? halfW : 0;
  const hh = Number.isFinite(halfH) && halfH >= 0 ? halfH : 0;
  const dir = finiteUnitDir(from, { x: cx, y: cy });
  if (dir === null) return { x: cx + hw, y: cy };

  const ax = Math.abs(dir.ux);
  const ay = Math.abs(dir.uy);
  const tx = ax > 0 ? hw / ax : Infinity;
  const ty = ay > 0 ? hh / ay : Infinity;
  const scale = Math.min(tx, ty);
  return {
    x: cx + dir.ux * scale,
    y: cy + dir.uy * scale,
  };
}

/** Computes the attachment point on a node's outline facing `from`. */
export function crossNode(node: ScgNode, from: Point, linkBox?: LinkBox): Point {
  if (isVisibleLink(node)) {
    const box = linkBox ?? estimateLinkBox(node);
    return rayRectIntersection(node.pos, from, box.width / 2, box.height / 2);
  }
  if (isNotDefineNodeScType(node.scType)) {
    return rayCircleIntersection(node.pos, from, NODE_NOT_DEFINE_RADIUS);
  }
  if (isVarNodeScType(node.scType)) {
    return rayRectIntersection(node.pos, from, NODE_VAR_HALF, NODE_VAR_HALF);
  }
  return rayCircleIntersection(node.pos, from, NODE_RADIUS);
}

function rayCircleIntersection(center: Point, from: Point, radius: number): Point {
  const cx = Number.isFinite(center.x) ? center.x : 0;
  const cy = Number.isFinite(center.y) ? center.y : 0;
  const r = Number.isFinite(radius) && radius >= 0 ? radius : 0;
  const dir = finiteUnitDir(from, { x: cx, y: cy });
  if (dir === null) return { x: cx + r, y: cy };
  return {
    x: cx + dir.ux * r,
    y: cy + dir.uy * r,
  };
}

/**
 * Computes the intersection of a line from `from` through the contour's bounding center
 * with the contour's polygon edges, picking the intersection closest to `from` (matching
 * `SCgContour::cross`).
 */
export function crossContour(points: readonly Point[], from: Point): Point {
  const pts = points.filter(isFinitePoint);
  if (pts.length === 0) return { x: 0, y: 0 };
  if (pts.length === 1) return { x: pts[0]!.x, y: pts[0]!.y };

  const box = polygonBbox(pts);
  const dxBox = box.maxX - box.minX;
  const dyBox = box.maxY - box.minY;
  const center: Point = {
    x: Number.isFinite(dxBox) ? box.minX + dxBox / 2 : box.minX * 0.5 + box.maxX * 0.5,
    y: Number.isFinite(dyBox) ? box.minY + dyBox / 2 : box.minY * 0.5 + box.maxY * 0.5,
  };
  const dir = finiteUnitDir(center, from);
  const ux = dir?.ux ?? 1;
  const uy = dir?.uy ?? 0;
  // Uniform scale factor keeps edge/ray differences finite even on ±1e308 contours.
  const s = !Number.isFinite(dxBox) || !Number.isFinite(dyBox) ? 0.25 : 1;
  const distFromCenter = isFinitePoint(from) ? Math.hypot(center.x * s - from.x * s, center.y * s - from.y * s) : 0;
  const kFrom = -distFromCenter;

  let bestK = Infinity;
  let bestPoint: Point | null = null;

  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const sx = b.x * s - a.x * s;
    const sy = b.y * s - a.y * s;
    const ax = a.x * s - center.x * s;
    const ay = a.y * s - center.y * s;
    const edgeLen = Math.hypot(sx, sy);

    if (edgeLen > 0) {
      const ex = sx / edgeLen;
      const ey = sy / edgeLen;
      const denom = ux * ey - uy * ex;
      if (Math.abs(denom) > 1e-9) {
        const k = (ax * ey - ay * ex) / denom;
        const w =
          edgeLen > 1e150
            ? (uy * (ax / edgeLen) - ux * (ay / edgeLen)) / denom
            : (uy * ax - ux * ay) / (denom * edgeLen);
        if (w >= -1e-9 && w <= 1 + 1e-9 && k >= kFrom - 1e-9 && k < bestK) {
          const cw = w < 0 ? 0 : w > 1 ? 1 : w;
          bestK = k;
          bestPoint = { x: lerpCoord(a.x, b.x, cw), y: lerpCoord(a.y, b.y, cw) };
        }
        continue;
      }
    }

    // Parallel, collinear, or zero-length edge: check perpendicular distance to ray line.
    const perp = Math.abs(ax * uy - ay * ux);
    if (perp <= 1e-6) {
      const ka = ax * ux + ay * uy;
      const kb = (b.x * s - center.x * s) * ux + (b.y * s - center.y * s) * uy;
      const kMin = Math.min(ka, kb);
      const kMax = Math.max(ka, kb);
      if (kMax >= kFrom - 1e-9) {
        const kHit = Math.max(kFrom, kMin);
        if (kHit < bestK) {
          const w = ka === kb ? 0 : Math.min(1, Math.max(0, (kHit - ka) / (kb - ka)));
          bestK = kHit;
          bestPoint = { x: lerpCoord(a.x, b.x, w), y: lerpCoord(a.y, b.y, w) };
        }
      }
    }
  }

  return bestPoint ?? center;
}

/** Returns total Euclidean arc length of an open polyline in scene units. */
export function polylineLength(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (!isFinitePoint(a) || !isFinitePoint(b)) continue;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

/** Returns point and tangent angle (radians) at `distance` along a polyline, or null if out of range. */
export function samplePolylineAtLength(
  points: readonly Point[],
  distance: number,
): { point: Point; angle: number } | null {
  if (!Number.isFinite(distance) || distance < 0 || points.length < 2) return null;
  let traversed = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (!isFinitePoint(a) || !isFinitePoint(b)) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.hypot(dx, dy);
    if (segLen === 0) continue;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(segLen)) {
      const sdx = b.x * 0.25 - a.x * 0.25;
      const sdy = b.y * 0.25 - a.y * 0.25;
      const sLen = Math.hypot(sdx, sdy);
      if (sLen === 0 || !Number.isFinite(sLen)) continue;
      const rem = distance - traversed;
      if (rem / 4 <= sLen) {
        return {
          point: { x: a.x + (sdx / sLen) * rem, y: a.y + (sdy / sLen) * rem },
          angle: Math.atan2(sdy, sdx),
        };
      }
      traversed += sLen * 4;
      continue;
    }
    if (traversed + segLen >= distance) {
      const t = (distance - traversed) / segLen;
      return {
        point: { x: lerpCoord(a.x, b.x, t), y: lerpCoord(a.y, b.y, t) },
        angle: Math.atan2(dy, dx),
      };
    }
    traversed += segLen;
  }
  return null;
}

/** Returns shortest Euclidean distance from `target` to an open or closed polyline. */
export function distanceToPolyline(points: readonly Point[], target: Point, closed = false): number {
  return closestDotOnPolyline(points, target, closed).distance;
}

/** Ray-casting point-in-polygon test for a simple closed polygon. */
export function pointInPolygon(points: readonly Point[], target: Point): boolean {
  if (points.length < 3 || !isFinitePoint(target)) return false;
  const pts = points.filter(isFinitePoint);
  if (pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const pi = pts[i]!;
    const pj = pts[j]!;
    if (pi.y > target.y !== pj.y > target.y) {
      const dy = pj.y - pi.y;
      const ratio = Number.isFinite(dy)
        ? (target.y - pi.y) / dy
        : (target.y * 0.5 - pi.y * 0.5) / (pj.y * 0.5 - pi.y * 0.5);
      const xCross = lerpCoord(pi.x, pj.x, ratio);
      if (target.x < xCross) inside = !inside;
    }
  }
  return inside;
}

/** Shoelace unsigned area of a closed polygon in squared scene units (origin-shifted for precision). */
export function polygonArea(points: readonly Point[]): number {
  const pts = points.filter(isFinitePoint);
  if (pts.length < 3) return 0;
  const origin = pts[0]!;

  let maxSpan = 0;
  let maxAbs = Math.max(Math.abs(origin.x), Math.abs(origin.y));
  for (const p of pts) {
    const dx = Math.abs(p.x - origin.x);
    const dy = Math.abs(p.y - origin.y);
    if (dx > maxSpan) maxSpan = dx;
    if (dy > maxSpan) maxSpan = dy;
    maxAbs = Math.max(maxAbs, Math.abs(p.x), Math.abs(p.y));
  }
  if (maxSpan === 0) return 0;
  const overflowSpan = !Number.isFinite(maxSpan);
  const scale = overflowSpan ? Math.max(1, maxAbs) : maxSpan > 1e150 ? maxSpan : 1;

  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const ax = overflowSpan ? a.x / scale - origin.x / scale : (a.x - origin.x) / scale;
    const ay = overflowSpan ? a.y / scale - origin.y / scale : (a.y - origin.y) / scale;
    const bx = overflowSpan ? b.x / scale - origin.x / scale : (b.x - origin.x) / scale;
    const by = overflowSpan ? b.y / scale - origin.y / scale : (b.y - origin.y) / scale;
    sum += ax * by - bx * ay;
  }
  return (Math.abs(sum) / 2) * scale * scale;
}

/** Bounding box centre of any closed polygon, `(0, 0)` when it has no finite points. */
export function polygonBboxCenter(points: readonly Point[]): Point {
  const box = polygonBbox(points);
  const dx = box.maxX - box.minX;
  const dy = box.maxY - box.minY;
  return {
    x: Number.isFinite(dx) ? box.minX + dx / 2 : box.minX * 0.5 + box.maxX * 0.5,
    y: Number.isFinite(dy) ? box.minY + dy / 2 : box.minY * 0.5 + box.maxY * 0.5,
  };
}

/** Axis-aligned bounding rectangle of a point set (zeroed rect when empty or all non-finite). */
export function polygonBbox(points: readonly Point[]): Rect {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (!isFinitePoint(p)) continue;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX, minY, maxX, maxY };
}

/** Nesting depth of a contour within ancestor contours (cycle-safe; `0` for top-level contours). */
export function contourDepth(doc: ScgDocument, contour: ScgContour): number {
  let depth = 0;
  let current = contour.parentId;
  const visited = new Set<string>([contour.id]);
  while (current !== NO_PARENT && !visited.has(current)) {
    visited.add(current);
    const parent = doc.elements.get(current);
    if (parent?.kind !== 'contour') break;
    depth++;
    current = parent.parentId;
  }
  return depth;
}

/** Effective sorting area for contour hit/nesting priority (falls back to bbox area on self-intersecting polygons). */
export function effectiveContourArea(points: readonly Point[]): number {
  if (points.length < 3) return Infinity;
  const area = polygonArea(points);
  if (area > 0 && Number.isFinite(area)) return area;
  const box = polygonBbox(points);
  const bboxArea = (box.maxX - box.minX) * (box.maxY - box.minY);
  return bboxArea > 0 ? bboxArea : Infinity;
}

/**
 * The innermost contour whose polygon contains `scenePoint` (highest nesting depth, then
 * smallest effective area wins), or `NO_PARENT` when the point lies on free canvas.
 */
export function innermostContourAt(doc: ScgDocument, scenePoint: Point, excludeIds?: ReadonlySet<string>): string {
  if (!isFinitePoint(scenePoint)) return NO_PARENT;
  let bestId = NO_PARENT;
  let bestDepth = -1;
  let bestArea = Infinity;
  for (const el of doc.elements.values()) {
    if (el.kind !== 'contour' || excludeIds?.has(el.id)) continue;
    if (el.points.length < 3 || !pointInPolygon(el.points, scenePoint)) continue;
    const depth = contourDepth(doc, el);
    const area = effectiveContourArea(el.points);
    if (depth > bestDepth || (depth === bestDepth && area < bestArea)) {
      bestDepth = depth;
      bestArea = area;
      bestId = el.id;
    }
  }
  return bestId;
}
