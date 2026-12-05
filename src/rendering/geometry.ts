/*
 * Pure-ES2023 SCg geometry: `cross` / `dotPos` semantics matching KBE (`segmentIndex + t`),
 * link box estimation, topological pair polyline resolution, polyline sampling, and scene
 * bounding boxes. No DOM APIs are used here so all logic runs in Node and WebView.
 */

import { NO_PARENT } from '../core/document.ts';
import { topoSort } from '../core/graph.ts';
import type { Point, ScgDocument, ScgElement, ScgNode, ScgPair } from '../core/model.ts';
import { isNotDefineNodeScType, isVarNodeScType } from '../core/types.ts';

export const NODE_RADIUS = 10;
export const NODE_VAR_HALF = 9;
export const NODE_NOT_DEFINE_RADIUS = 4;
export const LINK_MIN_WIDTH = 44;
export const LINK_MAX_WIDTH = 220;
export const LINK_MIN_HEIGHT = 28;
export const LINK_PADDING_X = 10;
export const LINK_PADDING_Y = 6;
export const BUS_WIDTH = 5;
export const CONTOUR_CORNER_RADIUS = 16;

const LINK_CHAR_WIDTH = 7.2;
const LINK_LINE_HEIGHT = 16;
const LINK_MAX_LINES = 4;
const LINK_MAX_CHARS_PER_LINE = 28;

export interface Rect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface LinkBox {
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
}

export interface SceneGeometry {
  readonly pairPolylines: ReadonlyMap<string, readonly Point[]>;
  readonly busPolylines: ReadonlyMap<string, readonly Point[]>;
  readonly linkBoxes: ReadonlyMap<string, LinkBox>;
  readonly bounds: Rect | null;
}

export function isVisibleLink(node: ScgNode): boolean {
  return node.content.kind !== 'empty' && node.content.visible;
}

/**
 * Estimates display lines and bounding size of a visible `sc-link` card in pure ES2023
 * (without Canvas `measureText` so layout and hit-testing remain headless).
 */
export function estimateLinkBox(node: ScgNode): LinkBox {
  const raw = node.content.kind === 'data' ? node.content.fileName.trim() || '[binary]' : node.content.data.trim();
  const text = raw.length > 0 ? raw : ' ';
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const lines: string[] = [];

  for (const rawLine of rawLines) {
    if (lines.length >= LINK_MAX_LINES) break;
    let remaining = rawLine;
    if (remaining.length === 0) {
      lines.push('');
      continue;
    }
    while (remaining.length > 0 && lines.length < LINK_MAX_LINES) {
      if (remaining.length <= LINK_MAX_CHARS_PER_LINE) {
        lines.push(remaining);
        remaining = '';
      } else if (lines.length === LINK_MAX_LINES - 1) {
        lines.push(`${remaining.slice(0, LINK_MAX_CHARS_PER_LINE - 1)}…`);
        remaining = '';
      } else {
        lines.push(remaining.slice(0, LINK_MAX_CHARS_PER_LINE));
        remaining = remaining.slice(LINK_MAX_CHARS_PER_LINE);
      }
    }
  }

  if (rawLines.length > LINK_MAX_LINES && lines.length === LINK_MAX_LINES) {
    const last = lines[LINK_MAX_LINES - 1] ?? '';
    if (!last.endsWith('…')) {
      lines[LINK_MAX_LINES - 1] = `${last.slice(0, Math.max(0, LINK_MAX_CHARS_PER_LINE - 1))}…`;
    }
  }

  let maxChars = 1;
  for (const line of lines) {
    if (line.length > maxChars) maxChars = line.length;
  }

  const width = Math.min(
    LINK_MAX_WIDTH,
    Math.max(LINK_MIN_WIDTH, Math.ceil(maxChars * LINK_CHAR_WIDTH + LINK_PADDING_X * 2)),
  );
  const height = Math.max(LINK_MIN_HEIGHT, lines.length * LINK_LINE_HEIGHT + LINK_PADDING_Y * 2);
  return { width, height, lines };
}

/**
 * Resolves a point on a polyline using KBE's `segmentIndex + t` encoding: the integer part
 * selects segment `[seg, seg + 1]`, and the fractional part interpolates within `[0, 1]`.
 */
export function pointOnPolyline(points: readonly Point[], dot: number): Point {
  const first = points[0];
  if (first === undefined) return { x: 0, y: 0 };
  if (points.length === 1) return { x: first.x, y: first.y };

  let seg = Number.isFinite(dot) ? Math.floor(dot) : 0;
  let t = Number.isFinite(dot) ? dot - seg : 0;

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
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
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
  if (first === undefined) return { dot: 0, point: { x: 0, y: 0 }, distance: Infinity };
  if (points.length === 1) {
    return {
      dot: 0,
      point: { x: first.x, y: first.y },
      distance: Math.hypot(target.x - first.x, target.y - first.y),
    };
  }

  let bestDistSq = Infinity;
  let bestDot = 0;
  let bestPoint: Point = { x: first.x, y: first.y };

  const segCount = closed ? points.length : points.length - 1;
  for (let i = 0; i < segCount; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    if (a === undefined || b === undefined) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
      t = ((target.x - a.x) * dx + (target.y - a.y) * dy) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    const px = a.x + dx * t;
    const py = a.y + dy * t;
    const dSq = (target.x - px) * (target.x - px) + (target.y - py) * (target.y - py);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestDot = i + t;
      bestPoint = { x: px, y: py };
    }
  }

  return { dot: bestDot, point: bestPoint, distance: Math.sqrt(bestDistSq) };
}

/** Intersects a ray from `center` toward `from` with an axis-aligned box `[center ± halfW/halfH]`. */
export function rayRectIntersection(center: Point, from: Point, halfW: number, halfH: number): Point {
  const dx = from.x - center.x;
  const dy = from.y - center.y;
  if (dx === 0 && dy === 0) return { x: center.x + halfW, y: center.y };

  const tx = dx !== 0 ? halfW / Math.abs(dx) : Infinity;
  const ty = dy !== 0 ? halfH / Math.abs(dy) : Infinity;
  const scale = Math.min(tx, ty);
  return {
    x: center.x + dx * scale,
    y: center.y + dy * scale,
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
  const dx = from.x - center.x;
  const dy = from.y - center.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return { x: center.x + radius, y: center.y };
  return {
    x: center.x + (dx / len) * radius,
    y: center.y + (dy / len) * radius,
  };
}

/**
 * Computes the intersection of a line from `from` through the contour's bounding center
 * with the contour's polygon edges, picking the intersection closest to `from` (matching
 * `SCgContour::cross`).
 */
export function crossContour(points: readonly Point[], from: Point): Point {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) {
    const p = points[0]!;
    return { x: p.x, y: p.y };
  }

  const center = polygonBboxCenter(points);
  let dx = center.x - from.x;
  let dy = center.y - from.y;
  let span = Math.hypot(dx, dy);

  const bbox = polygonBbox(points);
  const extent = bbox.maxX - bbox.minX + (bbox.maxY - bbox.minY) + 1;
  if (span === 0) {
    dx = 1;
    dy = 0;
    span = 1;
  }

  // Extend the ray past `center` so an `from` point inside the contour still hits an edge.
  const rayEndX = from.x + (dx / span) * (span + extent);
  const rayEndY = from.y + (dy / span) * (span + extent);

  let bestDistSq = Infinity;
  let bestPoint: Point | null = null;

  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    if (a === undefined || b === undefined) continue;
    const hit = segmentIntersection(from.x, from.y, rayEndX, rayEndY, a.x, a.y, b.x, b.y);
    if (hit === null) continue;
    const dSq = (hit.x - from.x) * (hit.x - from.x) + (hit.y - from.y) * (hit.y - from.y);
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestPoint = hit;
    }
  }

  return bestPoint ?? center;
}

function segmentIntersection(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  x4: number,
  y4: number,
): Point | null {
  const rx = x2 - x1;
  const ry = y2 - y1;
  const sx = x4 - x3;
  const sy = y4 - y3;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) return null;

  const qpx = x3 - x1;
  const qpy = y3 - y1;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;

  return { x: x1 + t * rx, y: y1 + t * ry };
}

export function polylineLength(points: readonly Point[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a === undefined || b === undefined) continue;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

/** Returns point and tangent angle (radians) at `distance` along a polyline, or null if out of range. */
export function samplePolylineAtLength(
  points: readonly Point[],
  distance: number,
): { point: Point; angle: number } | null {
  if (distance < 0 || points.length < 2) return null;
  let traversed = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a === undefined || b === undefined) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.hypot(dx, dy);
    if (segLen === 0) continue;
    if (traversed + segLen >= distance) {
      const t = (distance - traversed) / segLen;
      return {
        point: { x: a.x + dx * t, y: a.y + dy * t },
        angle: Math.atan2(dy, dx),
      };
    }
    traversed += segLen;
  }
  return null;
}

export function distanceToPolyline(points: readonly Point[], target: Point, closed = false): number {
  return closestDotOnPolyline(points, target, closed).distance;
}

export function pointInPolygon(points: readonly Point[], target: Point): boolean {
  if (points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const pi = points[i];
    const pj = points[j];
    if (pi === undefined || pj === undefined) continue;
    const intersects =
      pi.y > target.y !== pj.y > target.y && target.x < ((pj.x - pi.x) * (target.y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function polygonArea(points: readonly Point[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

/** Bounding box centre of any closed polygon, `(0, 0)` when it has no points. */
export function polygonBboxCenter(points: readonly Point[]): Point {
  const box = polygonBbox(points);
  return { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
}

export function polygonBbox(points: readonly Point[]): Rect {
  const first = points[0];
  if (first === undefined) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (p === undefined) continue;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * The innermost contour whose polygon contains `scenePoint` (smallest area wins), or
 * `NO_PARENT` when the point lies on free canvas.
 */
export function innermostContourAt(doc: ScgDocument, scenePoint: Point): string {
  let bestId = NO_PARENT;
  let bestArea = Infinity;
  for (const el of doc.elements.values()) {
    if (el.kind !== 'contour' || !pointInPolygon(el.points, scenePoint)) continue;
    const area = polygonArea(el.points);
    if (area < bestArea) {
      bestArea = area;
      bestId = el.id;
    }
  }
  return bestId;
}

/**
 * A representative scene point of an element — node centre, first bus point, contour bbox
 * centre, pair midpoint — or `null` when the element has no geometry yet. Used to decide
 * contour membership and label placement.
 */
export function elementAnchorPoint(el: ScgElement, geometry: SceneGeometry): Point | null {
  switch (el.kind) {
    case 'node':
      return { x: el.pos.x, y: el.pos.y };
    case 'bus': {
      const first = (geometry.busPolylines.get(el.id) ?? el.points)[0];
      return first !== undefined ? { x: first.x, y: first.y } : null;
    }
    case 'contour':
      return el.points.length > 0 ? polygonBboxCenter(el.points) : null;
    case 'pair': {
      const pts = geometry.pairPolylines.get(el.id);
      if (pts === undefined || pts.length < 2) return null;
      return pointOnPolyline(pts, (pts.length - 1) / 2);
    }
  }
}

/* ----------------------------------------------------- scene geometry */

function anchorFallback(
  element: ScgElement | undefined,
  dot: number,
  busPolylines: ReadonlyMap<string, readonly Point[]>,
  pairPolylines: ReadonlyMap<string, readonly Point[]>,
): Point {
  if (element === undefined) return { x: 0, y: 0 };
  switch (element.kind) {
    case 'node':
      return { x: element.pos.x, y: element.pos.y };
    case 'bus': {
      const pts = busPolylines.get(element.id) ?? element.points;
      return pointOnPolyline(pts, dot);
    }
    case 'pair': {
      const pts = pairPolylines.get(element.id);
      if (pts !== undefined && pts.length >= 2) return pointOnPolyline(pts, dot);
      if (element.points.length > 0) return pointOnPolyline(element.points, 0);
      return { x: 0, y: 0 };
    }
    case 'contour':
      return polygonBboxCenter(element.points);
  }
}

function crossEndpoint(
  element: ScgElement | undefined,
  from: Point,
  dot: number,
  linkBoxes: ReadonlyMap<string, LinkBox>,
  busPolylines: ReadonlyMap<string, readonly Point[]>,
  pairPolylines: ReadonlyMap<string, readonly Point[]>,
): Point {
  if (element === undefined) return { x: from.x, y: from.y };
  switch (element.kind) {
    case 'node':
      return crossNode(element, from, linkBoxes.get(element.id));
    case 'bus': {
      const pts = busPolylines.get(element.id) ?? element.points;
      return pointOnPolyline(pts, dot);
    }
    case 'pair': {
      const pts = pairPolylines.get(element.id);
      if (pts !== undefined && pts.length >= 2) return pointOnPolyline(pts, dot);
      return anchorFallback(element, dot, busPolylines, pairPolylines);
    }
    case 'contour':
      return crossContour(element.points, from);
  }
}

function resolvePairPolyline(
  doc: ScgDocument,
  pair: ScgPair,
  linkBoxes: ReadonlyMap<string, LinkBox>,
  busPolylines: ReadonlyMap<string, readonly Point[]>,
  pairPolylines: ReadonlyMap<string, readonly Point[]>,
): Point[] {
  const beginEl = doc.elements.get(pair.beginId);
  const endEl = doc.elements.get(pair.endId);

  let beginPoint = anchorFallback(beginEl, pair.beginDot, busPolylines, pairPolylines);
  let endPoint = anchorFallback(endEl, pair.endDot, busPolylines, pairPolylines);

  const midFirst = pair.points[0];
  const midLast = pair.points[pair.points.length - 1];

  const beginIsLine = beginEl?.kind === 'pair' || beginEl?.kind === 'bus';
  if (beginIsLine) {
    beginPoint = crossEndpoint(beginEl, midFirst ?? endPoint, pair.beginDot, linkBoxes, busPolylines, pairPolylines);
    endPoint = crossEndpoint(endEl, midLast ?? beginPoint, pair.endDot, linkBoxes, busPolylines, pairPolylines);
  } else {
    endPoint = crossEndpoint(endEl, midLast ?? beginPoint, pair.endDot, linkBoxes, busPolylines, pairPolylines);
    beginPoint = crossEndpoint(beginEl, midFirst ?? endPoint, pair.beginDot, linkBoxes, busPolylines, pairPolylines);
  }

  return [beginPoint, ...pair.points.map((p) => ({ x: p.x, y: p.y })), endPoint];
}

/** Pairs in dependency order (a pair on a pair comes after it); cyclic pairs go last. */
function orderPairsTopologically(doc: ScgDocument): ScgPair[] {
  const pairsById = new Map<string, ScgPair>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'pair') pairsById.set(el.id, el);
  }
  const ids = [...pairsById.keys()];
  const depsOf = (id: string): string[] => {
    const pair = pairsById.get(id)!;
    return [pair.beginId, pair.endId].filter((target) => pairsById.has(target));
  };
  const { ordered, cyclic } = topoSort(ids, depsOf);
  // Cyclic pairs still get finite fallback geometry, after everything they could depend on.
  return [...ordered, ...cyclic].map((id) => pairsById.get(id)!);
}

/**
 * Computes scene polylines for all buses and pairs (in topological dependency order),
 * visible link boxes, and overall scene bounds.
 */
export function buildSceneGeometry(doc: ScgDocument): SceneGeometry {
  const linkBoxes = new Map<string, LinkBox>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'node' && isVisibleLink(el)) {
      linkBoxes.set(el.id, estimateLinkBox(el));
    }
  }

  const busPolylines = new Map<string, readonly Point[]>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'bus') continue;
    const pts = el.points.map((p) => ({ x: p.x, y: p.y }));
    const owner = doc.elements.get(el.ownerId);
    if (owner?.kind === 'node' && pts.length >= 2 && pts[1] !== undefined) {
      pts[0] = crossNode(owner, pts[1], linkBoxes.get(owner.id));
    }
    busPolylines.set(el.id, pts);
  }

  const pairPolylines = new Map<string, readonly Point[]>();
  for (const pair of orderPairsTopologically(doc)) {
    pairPolylines.set(pair.id, resolvePairPolyline(doc, pair, linkBoxes, busPolylines, pairPolylines));
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const el of doc.elements.values()) {
    switch (el.kind) {
      case 'node': {
        const box = linkBoxes.get(el.id);
        if (box !== undefined) {
          expand(el.pos.x - box.width / 2, el.pos.y - box.height / 2);
          expand(el.pos.x + box.width / 2, el.pos.y + box.height / 2);
        } else {
          const r = isNotDefineNodeScType(el.scType) ? NODE_NOT_DEFINE_RADIUS : NODE_RADIUS;
          expand(el.pos.x - r, el.pos.y - r);
          expand(el.pos.x + r, el.pos.y + r);
        }
        break;
      }
      case 'bus': {
        const pts = busPolylines.get(el.id) ?? el.points;
        for (const p of pts) expand(p.x, p.y);
        break;
      }
      case 'contour': {
        for (const p of el.points) expand(p.x, p.y);
        break;
      }
      case 'pair': {
        const pts = pairPolylines.get(el.id);
        if (pts !== undefined) {
          for (const p of pts) expand(p.x, p.y);
        }
        break;
      }
    }
  }

  const bounds: Rect | null = Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  return { pairPolylines, busPolylines, linkBoxes, bounds };
}
