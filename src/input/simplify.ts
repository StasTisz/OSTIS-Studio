/*
 * Pure-ES2023 polyline simplification (Ramer-Douglas-Peucker) for high-frequency stylus
 * strokes, closed contours, and pair bend-point extraction.
 */

import type { Point } from '../core/model.ts';

function isFinitePoint(p: Point): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y);
}

function normalizeEpsilon(epsilon: number): number {
  return Number.isFinite(epsilon) ? Math.max(0, epsilon) : 0;
}

function pointToSegmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const px0 = p.x - a.x;
  const py0 = p.y - a.y;
  const maxAbs = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(px0), Math.abs(py0));
  if (maxAbs === 0) return 0;
  // Fast overflow-safe path for normal finite coordinates; uniform rescaling for extreme ranges (1e200, 1e308, 1e-200).
  if (Number.isFinite(maxAbs) && maxAbs <= 1e150 && maxAbs >= 1e-150) {
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.sqrt(px0 * px0 + py0 * py0);
    let t = (px0 * dx + py0 * dy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const rx = px0 - dx * t;
    const ry = py0 - dy * t;
    return Math.sqrt(rx * rx + ry * ry);
  }
  const scale = !Number.isFinite(maxAbs) || maxAbs > 1e150 ? 1e-160 : 1e160;
  const ax = a.x * scale;
  const ay = a.y * scale;
  const sdx = b.x * scale - ax;
  const sdy = b.y * scale - ay;
  const spx = p.x * scale - ax;
  const spy = p.y * scale - ay;
  const slen = Math.hypot(sdx, sdy);
  if (slen === 0) return Math.hypot(spx, spy) / scale;
  const ux = sdx / slen;
  const uy = sdy / slen;
  let t = (spx * ux + spy * uy) / slen;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(spx - sdx * t, spy - sdy * t) / scale;
}

function rdpIterative(points: readonly Point[], epsilon: number, keep: boolean[]): void {
  const stack: number[] = [0, points.length - 1];
  while (stack.length >= 2) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    if (end - start <= 1) continue;

    const first = points[start];
    const last = points[end];
    if (first === undefined || last === undefined) continue;

    let maxDist = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      if (p === undefined) continue;
      const d = pointToSegmentDistance(p, first, last);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }

    if (maxDist > epsilon && maxIdx !== -1) {
      keep[maxIdx] = true;
      stack.push(maxIdx, end, start, maxIdx);
    }
  }
}

/** Simplifies an open polyline with Ramer-Douglas-Peucker while preserving endpoints. */
export function simplifyPolyline(points: readonly Point[], epsilon: number): Point[] {
  const clean = points.filter(isFinitePoint);
  if (clean.length === 0) return [];
  if (clean.length <= 2) return clean.map((p) => ({ x: p.x, y: p.y }));

  const keep = new Array<boolean>(clean.length).fill(false);
  keep[0] = true;
  keep[clean.length - 1] = true;
  rdpIterative(clean, normalizeEpsilon(epsilon), keep);

  const result: Point[] = [];
  for (let i = 0; i < clean.length; i++) {
    if (keep[i]) {
      const p = clean[i]!;
      result.push({ x: p.x, y: p.y });
    }
  }
  return result;
}

/**
 * Simplifies a freehand closed stroke into a polygon without duplicating the closing
 * vertex. Returns `[]` if fewer than 3 distinct vertices remain.
 */
export function simplifyClosedPolygon(points: readonly Point[], epsilon: number): Point[] {
  const eps = normalizeEpsilon(epsilon);
  const working = points.filter(isFinitePoint).map((p) => ({ x: p.x, y: p.y }));
  if (working.length < 3) return [];
  const first = working[0]!;
  const last = working[working.length - 1]!;
  if (Math.hypot(last.x - first.x, last.y - first.y) <= Math.max(eps * 1.5, 4)) {
    working.pop();
  }
  if (working.length < 3) return [];

  // Split at the vertex farthest from the first vertex so both halves simplify cleanly.
  let farIdx = 1;
  let farDist = -1;
  for (let i = 1; i < working.length; i++) {
    const p = working[i]!;
    const d = Math.hypot(p.x - first.x, p.y - first.y);
    if (d > farDist) {
      farDist = d;
      farIdx = i;
    }
  }

  const firstHalf = simplifyPolyline(working.slice(0, farIdx + 1), eps);
  const secondHalf = simplifyPolyline([...working.slice(farIdx), first], eps);
  const combined = [...firstHalf, ...secondHalf.slice(1, -1)];

  const deduped: Point[] = [];
  for (const p of combined) {
    const prev = deduped[deduped.length - 1];
    if (prev === undefined || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-3) {
      deduped.push(p);
    }
  }
  if (deduped.length >= 2) {
    const head = deduped[0]!;
    const tail = deduped[deduped.length - 1]!;
    if (Math.hypot(tail.x - head.x, tail.y - head.y) <= 1e-3) deduped.pop();
  }
  return deduped.length >= 3 ? deduped : [];
}

/**
 * Extracts intermediate bend points between `start` and `end`. Returns `[]` for nearly
 * straight strokes so straight SCg pairs remain clean 2-point lines.
 */
export function extractPairBendPoints(
  strokePoints: readonly Point[],
  start: Point,
  end: Point,
  epsilon: number,
): Point[] {
  if (!isFinitePoint(start) || !isFinitePoint(end)) return [];
  const full: Point[] = [{ x: start.x, y: start.y }, ...strokePoints.filter(isFinitePoint), { x: end.x, y: end.y }];
  const simplified = simplifyPolyline(full, epsilon);
  if (simplified.length <= 2) return [];
  return simplified.slice(1, -1);
}
