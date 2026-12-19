/*
 * Pure-ES2023 SCg scene geometry: topological pair polyline resolution, element anchor
 * points, scene bounds computation, and re-exports of geometry primitives.
 */

import { topoSort } from '../core/graph.ts';
import type { Point, ScgDocument, ScgElement, ScgPair } from '../core/model.ts';
import { isNotDefineNodeScType, isVarNodeScType } from '../core/types.ts';
import {
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  crossContour,
  crossNode,
  estimateLinkBox,
  isVisibleLink,
  pointOnPolyline,
  polygonBboxCenter,
  type LinkBox,
  type Rect,
} from './primitives.ts';

export * from './primitives.ts';

/** Precomputed scene polylines, `sc-link` card dimensions, and overall bounding box for a document revision. */
export interface SceneGeometry {
  readonly pairPolylines: ReadonlyMap<string, readonly Point[]>;
  readonly busPolylines: ReadonlyMap<string, readonly Point[]>;
  readonly linkBoxes: ReadonlyMap<string, LinkBox>;
  readonly bounds: Rect | null;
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

function computeSceneBounds(
  doc: ScgDocument,
  linkBoxes: ReadonlyMap<string, LinkBox>,
  busPolylines: ReadonlyMap<string, readonly Point[]>,
  pairPolylines: ReadonlyMap<string, readonly Point[]>,
  excludeIds?: ReadonlySet<string>,
): Rect | null {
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
    if (excludeIds?.has(el.id)) continue;
    switch (el.kind) {
      case 'node': {
        const box = linkBoxes.get(el.id);
        if (box !== undefined) {
          expand(el.pos.x - box.width / 2, el.pos.y - box.height / 2);
          expand(el.pos.x + box.width / 2, el.pos.y + box.height / 2);
        } else {
          const r = isNotDefineNodeScType(el.scType)
            ? NODE_NOT_DEFINE_RADIUS
            : isVarNodeScType(el.scType)
              ? NODE_VAR_HALF
              : NODE_RADIUS;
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

  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

/** Computes bounding box of visible elements in `doc`, excluding any ids in `excludeIds`. */
export function computeVisibleBounds(
  doc: ScgDocument,
  geometry: SceneGeometry,
  excludeIds?: ReadonlySet<string>,
): Rect | null {
  if (excludeIds === undefined || excludeIds.size === 0) return geometry.bounds;
  return computeSceneBounds(doc, geometry.linkBoxes, geometry.busPolylines, geometry.pairPolylines, excludeIds);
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
    if (owner?.kind === 'node' && pts.length >= 2) {
      let target = pts[1]!;
      for (let k = 1; k < pts.length; k++) {
        const pt = pts[k]!;
        if (Math.hypot(pt.x - owner.pos.x, pt.y - owner.pos.y) > 1e-6) {
          target = pt;
          break;
        }
      }
      pts[0] = crossNode(owner, target, linkBoxes.get(owner.id));
    }
    busPolylines.set(el.id, pts);
  }

  const pairPolylines = new Map<string, readonly Point[]>();
  for (const pair of orderPairsTopologically(doc)) {
    pairPolylines.set(pair.id, resolvePairPolyline(doc, pair, linkBoxes, busPolylines, pairPolylines));
  }

  const bounds = computeSceneBounds(doc, linkBoxes, busPolylines, pairPolylines);
  return { pairPolylines, busPolylines, linkBoxes, bounds };
}
