/*
 * Contour fitting and bottom-up expansion helpers for `computeIncrementalLayout`:
 * - Wraps unpinned contours that enclose pinned descendants (`LA-C3`).
 * - Expands pinned contours only when new unpinned content overflows them (`LA-M2`).
 */

import { NO_PARENT } from '../../core/document.ts';
import type { Point, ScgDocument, ScgElement } from '../../core/model.ts';
import { pointInPolygon } from '../geometry.ts';
import { nodeExtent } from './context.ts';
import {
  boxAt,
  emptyMutableBox,
  expandBox,
  expandContourPolygon,
  mergeBox,
  pointsBox,
  scopeDepth,
  type MutableBox,
} from './incrementalHelpers.ts';
import type { IncrementalState } from './incrementalSubgraph.ts';
import type { Box } from './types.ts';

function ancestorChain(effectiveParent: ReadonlyMap<string, string>, id: string): string[] {
  const chain: string[] = [];
  let cur = effectiveParent.get(id) ?? NO_PARENT;
  while (cur !== NO_PARENT) {
    chain.push(cur);
    cur = effectiveParent.get(cur) ?? NO_PARENT;
  }
  chain.push(NO_PARENT);
  return chain;
}

function effectiveElementScope(
  doc: ScgDocument,
  el: ScgElement,
  effectiveParent: ReadonlyMap<string, string>,
  busOwner: ReadonlyMap<string, string>,
): string {
  if (el.kind === 'bus') {
    return effectiveParent.get(el.ownerId) ?? effectiveParent.get(el.id) ?? NO_PARENT;
  }
  if (el.kind === 'pair') {
    const begId = busOwner.get(el.beginId) ?? el.beginId;
    const endId = busOwner.get(el.endId) ?? el.endId;
    const begEl = doc.elements.get(begId);
    const endEl = doc.elements.get(endId);
    if (begEl !== undefined && endEl !== undefined && begEl.kind !== 'pair' && endEl.kind !== 'pair') {
      const beginAnc = ancestorChain(effectiveParent, begId);
      const endAnc = new Set(ancestorChain(effectiveParent, endId));
      return beginAnc.find((a) => endAnc.has(a)) ?? NO_PARENT;
    }
  }
  return effectiveParent.get(el.id) ?? NO_PARENT;
}

function measureChildElement(
  state: IncrementalState,
  el: ScgElement,
  targetBox: MutableBox,
  anchorsOut: Point[],
): void {
  const { snapshot, resolveLabel } = state;
  if (el.kind === 'node') {
    const pos = snapshot.nodePositions.get(el.id) ?? el.pos;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    mergeBox(targetBox, boxAt(pos, nodeExtent(el, resolveLabel)));
    anchorsOut.push(pos);
  } else if (el.kind === 'contour') {
    const pts = snapshot.contourPoints.get(el.id) ?? el.points;
    for (const p of pts) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      expandBox(targetBox, p.x, p.y);
      anchorsOut.push(p);
    }
  } else if (el.kind === 'pair') {
    const pts = snapshot.pairShapes.get(el.id)?.points ?? el.points;
    for (const p of pts) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      expandBox(targetBox, p.x, p.y, 16, 16);
      anchorsOut.push(p);
    }
  } else if (el.kind === 'bus') {
    const pts = snapshot.busPoints.get(el.id) ?? el.points;
    for (const p of pts) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      expandBox(targetBox, p.x, p.y, 10, 10);
      anchorsOut.push(p);
    }
  }
}

/** Finds unpinned contours that have at least one pinned descendant at any nesting depth (LA-C3). */
export function findUnpinnedContoursWithPinnedDescendants(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  effectiveParent: ReadonlyMap<string, string>,
  busOwner: ReadonlyMap<string, string>,
): Set<string> {
  const anchored = new Set<string>();
  for (const id of pinnedIds) {
    const el = doc.elements.get(id);
    if (el === undefined) continue;
    let cur = effectiveElementScope(doc, el, effectiveParent, busOwner);
    while (cur !== NO_PARENT) {
      if (!pinnedIds.has(cur)) anchored.add(cur);
      cur = effectiveParent.get(cur) ?? NO_PARENT;
    }
  }
  return anchored;
}

/** Fits an unpinned contour tightly around all its (pinned and unpinned) children (LA-C3). */
export function fitUnpinnedAnchoredContour(
  state: IncrementalState,
  contourId: string,
  contourPadding: number,
  expandedContourIds: Set<string>,
): Box | null {
  const { doc, snapshot, effectiveParent, busOwner, resolveLabel, placedContourBoxes } = state;
  const contour = doc.elements.get(contourId);
  if (contour?.kind !== 'contour') return null;

  const req = emptyMutableBox();
  const anchors: Point[] = [];
  for (const el of doc.elements.values()) {
    if (el.id === contourId || effectiveElementScope(doc, el, effectiveParent, busOwner) !== contourId) continue;
    measureChildElement(state, el, req, anchors);
  }
  if (!Number.isFinite(req.minX)) return null;

  const topPad = resolveLabel(contour).length > 0 ? contourPadding + 16 : contourPadding;
  const paddedBox: Box = {
    minX: req.minX - contourPadding,
    minY: req.minY - topPad,
    maxX: req.maxX + contourPadding,
    maxY: req.maxY + contourPadding,
  };
  const rectPts: Point[] = [
    { x: paddedBox.minX, y: paddedBox.minY },
    { x: paddedBox.maxX, y: paddedBox.minY },
    { x: paddedBox.maxX, y: paddedBox.maxY },
    { x: paddedBox.minX, y: paddedBox.maxY },
  ];
  snapshot.contourPoints.set(contourId, rectPts);
  placedContourBoxes.set(contourId, paddedBox);
  expandedContourIds.add(contourId);
  return paddedBox;
}

/**
 * Expands one pinned contour only when newly added/changed unpinned content overflows its
 * bounding box or falls outside a concave polygon, leaving tight already-pinned borders intact (LA-M2).
 */
export function expandSinglePinnedContour(
  state: IncrementalState,
  contourId: string,
  contourPadding: number,
  expandedContourIds: Set<string>,
): Box | null {
  const { doc, pinnedIds, snapshot, effectiveParent, busOwner, resolveLabel, placedContourBoxes } = state;
  const contour = doc.elements.get(contourId);
  if (contour?.kind !== 'contour') return null;
  const curPts = snapshot.contourPoints.get(contourId) ?? contour.points;
  const curBox = pointsBox(curPts);
  const newReq = emptyMutableBox();
  const newAnchors: Point[] = [];
  const allAnchors: Point[] = [];
  const dummyBox = emptyMutableBox();

  for (const el of doc.elements.values()) {
    if (el.id === contourId || effectiveElementScope(doc, el, effectiveParent, busOwner) !== contourId) continue;
    const isChangedChild = !pinnedIds.has(el.id) || expandedContourIds.has(el.id);
    if (isChangedChild) {
      if (el.kind === 'pair') {
        const pts = snapshot.pairShapes.get(el.id)?.points ?? el.points;
        if (pts.length === 0) continue;
      }
      measureChildElement(state, el, newReq, newAnchors);
      measureChildElement(state, el, dummyBox, allAnchors);
    } else {
      measureChildElement(state, el, dummyBox, allAnchors);
    }
  }
  if (!Number.isFinite(newReq.minX)) return null;

  const topPad = resolveLabel(contour).length > 0 ? contourPadding + 16 : contourPadding;
  const unionBox: Box = {
    minX: Math.min(curBox.minX, newReq.minX - contourPadding),
    minY: Math.min(curBox.minY, newReq.minY - topPad),
    maxX: Math.max(curBox.maxX, newReq.maxX + contourPadding),
    maxY: Math.max(curBox.maxY, newReq.maxY + contourPadding),
  };
  const exceedsBox =
    unionBox.minX < curBox.minX ||
    unionBox.minY < curBox.minY ||
    unionBox.maxX > curBox.maxX ||
    unionBox.maxY > curBox.maxY;
  const anyNewOutsidePolygon = curPts.length < 3 || newAnchors.some((pt) => !pointInPolygon(curPts, pt));
  if (!exceedsBox && !anyNewOutsidePolygon) return null;

  const expanded = expandContourPolygon(curPts, curBox, unionBox, allAnchors);
  snapshot.contourPoints.set(contourId, expanded);
  const nextBox = pointsBox(expanded);
  placedContourBoxes.set(contourId, nextBox);
  expandedContourIds.add(contourId);
  return nextBox;
}

/** Finalizes anchored/satellite-bearing unpinned contours and expands affected pinned contours bottom-up (LA-C3 + LA-M2). */
export function finalizeContoursBottomUp(
  state: IncrementalState,
  anchoredUnpinnedContours: ReadonlySet<string>,
  handledSatelliteIds: ReadonlySet<string>,
  contourPadding: number,
  expandedContourIds: Set<string>,
): void {
  const { doc, pinnedIds, snapshot, effectiveParent, busOwner } = state;
  const unpinnedToFit = new Set<string>(anchoredUnpinnedContours);
  const candidateContours = new Set<string>(anchoredUnpinnedContours);

  for (const el of doc.elements.values()) {
    if (pinnedIds.has(el.id) && !expandedContourIds.has(el.id)) continue;
    if (el.kind === 'pair') {
      const pts = snapshot.pairShapes.get(el.id)?.points ?? el.points;
      if (pts.length === 0) continue;
    }
    const isSatellite = handledSatelliteIds.has(el.id);
    let cur = effectiveElementScope(doc, el, effectiveParent, busOwner);
    while (cur !== NO_PARENT) {
      if (pinnedIds.has(cur) || unpinnedToFit.has(cur)) {
        candidateContours.add(cur);
      } else if (isSatellite) {
        unpinnedToFit.add(cur);
        candidateContours.add(cur);
      }
      cur = effectiveParent.get(cur) ?? NO_PARENT;
    }
  }
  if (candidateContours.size === 0) return;

  const ordered = [...candidateContours].sort(
    (a, b) => scopeDepth(b, effectiveParent) - scopeDepth(a, effectiveParent),
  );
  for (const contourId of ordered) {
    if (unpinnedToFit.has(contourId)) {
      fitUnpinnedAnchoredContour(state, contourId, contourPadding, expandedContourIds);
    } else {
      expandSinglePinnedContour(state, contourId, contourPadding, expandedContourIds);
    }
  }
}
