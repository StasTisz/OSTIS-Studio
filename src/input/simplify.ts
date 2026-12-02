/*
 * Pure-ES2023 polyline simplification (Ramer-Douglas-Peucker) for high-frequency stylus
 * strokes, closed contours, and pair bend-point extraction.
 */

import type { Point } from '../core/model.ts';

function pointToSegmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

function rdpRange(points: readonly Point[], start: number, end: number, epsilon: number, keep: boolean[]): void {
  let maxDist = -1;
  let maxIdx = -1;
  const first = points[start];
  const last = points[end];
  if (first === undefined || last === undefined) return;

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
    rdpRange(points, start, maxIdx, epsilon, keep);
    rdpRange(points, maxIdx, end, epsilon, keep);
  }
}

/** Simplifies an open polyline with Ramer-Douglas-Peucker while preserving endpoints. */
export function simplifyPolyline(points: readonly Point[], epsilon: number): Point[] {
  if (points.length === 0) return [];
  if (points.length <= 2) return points.map((p) => ({ x: p.x, y: p.y }));

  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = true;
  keep[points.length - 1] = true;
  rdpRange(points, 0, points.length - 1, Math.max(0, epsilon), keep);

  const result: Point[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) {
      const p = points[i]!;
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
  if (points.length < 3) return [];
  const working = points.map((p) => ({ x: p.x, y: p.y }));
  const first = working[0]!;
  const last = working[working.length - 1]!;
  if (Math.hypot(last.x - first.x, last.y - first.y) <= Math.max(epsilon * 1.5, 4)) {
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

  const firstHalf = simplifyPolyline(working.slice(0, farIdx + 1), epsilon);
  const secondHalf = simplifyPolyline([...working.slice(farIdx), first], epsilon);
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
  const full: Point[] = [{ x: start.x, y: start.y }, ...strokePoints, { x: end.x, y: end.y }];
  const simplified = simplifyPolyline(full, epsilon);
  if (simplified.length <= 2) return [];
  return simplified.slice(1, -1);
}
