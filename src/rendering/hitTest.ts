/*
 * Pointer-aware hit-testing and snap-target lookup over SCg scene geometry.
 */

import type { ElementKind, Point, ScgContour, ScgDocument, ScgElement, ScgNode } from '../core/model.ts';
import type { PointerKind } from '../core/pointer.ts';
import { isNotDefineNodeScType, isVarNodeScType } from '../core/types.ts';
import {
  BUS_WIDTH,
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  closestDotOnPolyline,
  contourDepth,
  effectiveContourArea,
  isVisibleLink,
  pointInPolygon,
  type LinkBox,
  type SceneGeometry,
} from './geometry.ts';
import { screenToScene, type Viewport } from './viewport.ts';

/** Alias of `PointerKind` from core; kept for callers that import it from here. */
export type InputPointerKind = PointerKind;

/** Default pointer hit-test tolerances in CSS screen pixels per input channel. */
export const DEFAULT_HIT_TOLERANCE_PX: Readonly<Record<PointerKind, number>> = {
  pen: 8,
  mouse: 10,
  touch: 20,
};

const PAIR_HIT_HALF_WIDTH = 4;

/** Closest SCg element matched by `hitTest` / `findSnapTarget`, including polyline `dot` offset. */
export interface HitResult {
  readonly elementId: string;
  readonly kind: ElementKind;
  readonly distance: number;
  /** KBE `segmentIndex + t` dot position for pair/bus/contour attachments; 0 for nodes. */
  readonly dot: number;
  readonly point: Point;
}

/** Filter options passed to `hitTest` / `hitTestScreen`. */
export interface HitTestOptions {
  readonly excludeIds?: ReadonlySet<string>;
}

function hitNode(node: ScgNode, scenePoint: Point, toleranceScene: number, linkBox?: LinkBox): number | null {
  if (isVisibleLink(node) && linkBox !== undefined) {
    const halfW = linkBox.width / 2;
    const halfH = linkBox.height / 2;
    const dx = Math.max(0, Math.abs(scenePoint.x - node.pos.x) - halfW);
    const dy = Math.max(0, Math.abs(scenePoint.y - node.pos.y) - halfH);
    const dist = Math.hypot(dx, dy);
    return dist <= toleranceScene ? dist : null;
  }

  if (isVarNodeScType(node.scType)) {
    const dx = Math.max(0, Math.abs(scenePoint.x - node.pos.x) - NODE_VAR_HALF);
    const dy = Math.max(0, Math.abs(scenePoint.y - node.pos.y) - NODE_VAR_HALF);
    const dist = Math.hypot(dx, dy);
    return dist <= toleranceScene ? dist : null;
  }

  const radius = isNotDefineNodeScType(node.scType) ? NODE_NOT_DEFINE_RADIUS : NODE_RADIUS;
  const dist = Math.hypot(scenePoint.x - node.pos.x, scenePoint.y - node.pos.y);
  return dist <= radius + toleranceScene ? Math.max(0, dist - radius) : null;
}

/**
 * Finds the topmost hit element at `scenePoint` within `toleranceScene` using canonical
 * SCg priority: `node` → `pair` → `bus` → `contour` (innermost nested contour first).
 */
export function hitTest(
  doc: ScgDocument,
  geometry: SceneGeometry,
  scenePoint: Point,
  toleranceScene: number,
  options: HitTestOptions = {},
): HitResult | null {
  if (!Number.isFinite(scenePoint.x) || !Number.isFinite(scenePoint.y)) return null;
  const tol = Number.isFinite(toleranceScene) && toleranceScene >= 0 ? toleranceScene : 0;
  const excludeIds = options.excludeIds;
  const elements: ScgElement[] = [...doc.elements.values()].reverse();

  // 1. Nodes.
  let bestNode: HitResult | null = null;
  for (const el of elements) {
    if (el.kind !== 'node' || excludeIds?.has(el.id)) continue;
    const dist = hitNode(el, scenePoint, tol, geometry.linkBoxes.get(el.id));
    if (dist !== null && (bestNode === null || dist < bestNode.distance)) {
      bestNode = {
        elementId: el.id,
        kind: 'node',
        distance: dist,
        dot: 0,
        point: { x: el.pos.x, y: el.pos.y },
      };
    }
  }
  if (bestNode !== null) return bestNode;

  // 2. Pairs.
  let bestPair: HitResult | null = null;
  for (const el of elements) {
    if (el.kind !== 'pair' || excludeIds?.has(el.id)) continue;
    const poly = geometry.pairPolylines.get(el.id);
    if (poly === undefined || poly.length < 2) continue;
    const hit = closestDotOnPolyline(poly, scenePoint);
    if (hit.distance <= tol + PAIR_HIT_HALF_WIDTH) {
      if (bestPair === null || hit.distance < bestPair.distance) {
        bestPair = {
          elementId: el.id,
          kind: 'pair',
          distance: hit.distance,
          dot: hit.dot,
          point: hit.point,
        };
      }
    }
  }
  if (bestPair !== null) return bestPair;

  // 3. Buses.
  let bestBus: HitResult | null = null;
  for (const el of elements) {
    if (el.kind !== 'bus' || excludeIds?.has(el.id)) continue;
    const poly = geometry.busPolylines.get(el.id) ?? el.points;
    if (poly.length < 2) continue;
    const hit = closestDotOnPolyline(poly, scenePoint);
    if (hit.distance <= tol + BUS_WIDTH / 2) {
      if (bestBus === null || hit.distance < bestBus.distance) {
        bestBus = {
          elementId: el.id,
          kind: 'bus',
          distance: hit.distance,
          dot: hit.dot,
          point: hit.point,
        };
      }
    }
  }
  if (bestBus !== null) return bestBus;

  // 4. Contours (prefer deepest nested contour, then smallest effective area; ignore <3 points).
  let bestContour: { hit: HitResult; depth: number; area: number } | null = null;
  for (const el of elements) {
    if (el.kind !== 'contour' || excludeIds?.has(el.id)) continue;
    const contour: ScgContour = el;
    if (contour.points.length < 3) continue;
    const edgeHit = closestDotOnPolyline(contour.points, scenePoint, true);
    const inside = pointInPolygon(contour.points, scenePoint);
    if (inside || edgeHit.distance <= tol) {
      const depth = contourDepth(doc, contour);
      const area = effectiveContourArea(contour.points);
      const distance = inside ? 0 : edgeHit.distance;
      if (
        bestContour === null ||
        depth > bestContour.depth ||
        (depth === bestContour.depth && area < bestContour.area)
      ) {
        bestContour = {
          depth,
          area,
          hit: {
            elementId: contour.id,
            kind: 'contour',
            distance,
            dot: edgeHit.dot,
            point: edgeHit.point,
          },
        };
      }
    }
  }

  return bestContour?.hit ?? null;
}

/** Convenience wrapper converting `screenPoint` and pointer-channel tolerance to scene space before `hitTest`. */
export function hitTestScreen(
  doc: ScgDocument,
  geometry: SceneGeometry,
  viewport: Viewport,
  screenPoint: Point,
  pointerKind: PointerKind,
  options?: HitTestOptions,
): HitResult | null {
  if (
    !Number.isFinite(viewport.zoom) ||
    viewport.zoom <= 0 ||
    !Number.isFinite(viewport.panX) ||
    !Number.isFinite(viewport.panY) ||
    !Number.isFinite(screenPoint.x) ||
    !Number.isFinite(screenPoint.y)
  ) {
    return null;
  }
  const scenePoint = screenToScene(viewport, screenPoint);
  const toleranceScene = DEFAULT_HIT_TOLERANCE_PX[pointerKind] / viewport.zoom;
  return hitTest(doc, geometry, scenePoint, toleranceScene, options);
}

/** Finds the nearest snappable SCg element for pair endpoint attachment, optionally excluding IDs. */
export function findSnapTarget(
  doc: ScgDocument,
  geometry: SceneGeometry,
  scenePoint: Point,
  toleranceScene: number,
  excludeIds?: ReadonlySet<string>,
): HitResult | null {
  return hitTest(doc, geometry, scenePoint, toleranceScene, excludeIds !== undefined ? { excludeIds } : undefined);
}

/** Selected-element vertex or pair-segment midpoint handle hit by `hitHandle`. */
export interface HandleHit {
  readonly elementId: string;
  readonly kind: 'vertex' | 'midpoint';
  /** Index in `element.points` (for `vertex`), or insertion index in `pair.points` (for `midpoint`). */
  readonly pointIndex: number;
  readonly point: Point;
  readonly distance: number;
}

const HANDLE_HIT_RADIUS = 6;

/**
 * Checks whether `scenePoint` hits an editable vertex handle (or pair segment midpoint)
 * on any currently selected element. Existing vertices take priority over midpoints.
 */
export function hitHandle(
  doc: ScgDocument,
  geometry: SceneGeometry,
  selectedIds: ReadonlySet<string>,
  scenePoint: Point,
  toleranceScene: number,
): HandleHit | null {
  if (selectedIds.size === 0 || !Number.isFinite(scenePoint.x) || !Number.isFinite(scenePoint.y)) return null;
  const tol = Number.isFinite(toleranceScene) && toleranceScene >= 0 ? toleranceScene : 0;
  const maxDist = tol + HANDLE_HIT_RADIUS;

  let bestVertex: HandleHit | null = null;
  let bestMidpoint: HandleHit | null = null;

  for (const id of selectedIds) {
    const el = doc.elements.get(id);
    if (el === undefined || el.kind === 'node') continue;

    const startIdx = el.kind === 'bus' ? 1 : 0;
    for (let i = startIdx; i < el.points.length; i++) {
      const pt = el.points[i];
      if (pt === undefined) continue;
      const dist = Math.hypot(scenePoint.x - pt.x, scenePoint.y - pt.y);
      if (dist <= maxDist && (bestVertex === null || dist < bestVertex.distance)) {
        bestVertex = {
          elementId: el.id,
          kind: 'vertex',
          pointIndex: i,
          point: { x: pt.x, y: pt.y },
          distance: dist,
        };
      }
    }

    if (el.kind === 'pair') {
      const poly = geometry.pairPolylines.get(el.id);
      if (poly !== undefined && poly.length >= 2) {
        for (let i = 0; i < poly.length - 1; i++) {
          const a = poly[i];
          const b = poly[i + 1];
          if (a === undefined || b === undefined) continue;
          const midX = a.x * 0.5 + b.x * 0.5;
          const midY = a.y * 0.5 + b.y * 0.5;
          const dist = Math.hypot(scenePoint.x - midX, scenePoint.y - midY);
          if (dist <= maxDist && (bestMidpoint === null || dist < bestMidpoint.distance)) {
            bestMidpoint = {
              elementId: el.id,
              kind: 'midpoint',
              pointIndex: i,
              point: { x: midX, y: midY },
              distance: dist,
            };
          }
        }
      }
    }
  }

  return bestVertex ?? bestMidpoint;
}

/**
 * Finds an existing bend vertex on any element (selected or not) that can be safely erased
 * without violating minimum point counts (`pair` >= 0, `bus` > 2, `contour` > 3).
 */
export function hitErasableVertex(
  doc: ScgDocument,
  scenePoint: Point,
  toleranceScene: number,
  excludeIds?: ReadonlySet<string>,
): HandleHit | null {
  if (!Number.isFinite(scenePoint.x) || !Number.isFinite(scenePoint.y)) return null;
  const tol = Number.isFinite(toleranceScene) && toleranceScene >= 0 ? toleranceScene : 0;
  const maxDist = tol + HANDLE_HIT_RADIUS;
  let best: HandleHit | null = null;
  const elements = [...doc.elements.values()].reverse();

  for (const el of elements) {
    if (el.kind === 'node' || excludeIds?.has(el.id)) continue;
    if (el.kind === 'bus' && el.points.length <= 2) continue;
    if (el.kind === 'contour' && el.points.length <= 3) continue;

    const startIdx = el.kind === 'bus' ? 1 : 0;
    for (let i = startIdx; i < el.points.length; i++) {
      const pt = el.points[i];
      if (pt === undefined) continue;
      const dist = Math.hypot(scenePoint.x - pt.x, scenePoint.y - pt.y);
      if (dist <= maxDist && (best === null || dist < best.distance)) {
        best = {
          elementId: el.id,
          kind: 'vertex',
          pointIndex: i,
          point: { x: pt.x, y: pt.y },
          distance: dist,
        };
      }
    }
  }

  return best;
}
