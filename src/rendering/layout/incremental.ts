/*
 * Pure incremental SCg auto-layout (`computeIncrementalLayout`): keeps elements in `pinnedIds`
 * fixed in place while laying out newly added elements (from `@ostis-studio-layout:v1` edits or
 * Stage 2 `sc-server` pulls/events):
 * - Pure function returning `LayoutSnapshot` with zero mutation of `doc`.
 * - Topological multi-pass cloning of pair-on-pair chains (via `incrementalSubgraph.ts`).
 * - Collision-free placement of unpinned edge-attribute satellites and `lang_*` link tags.
 * - Neighbor-anchored placement of new unpinned components near their pinned neighbors.
 * - Bottom-up auto-expansion of pinned contours when new child elements are added inside them.
 */

import { NO_PARENT } from '../../core/document.ts';
import {
  buildDisplayLabelResolver,
  type Point,
  type ScgContour,
  type ScgDocument,
  type ScgNode,
  type ScgPair,
} from '../../core/model.ts';
import { isMembershipArcScType } from '../../core/types.ts';
import { estimateLinkBox, isVisibleLink } from '../geometry.ts';
import { nodeExtent } from './context.ts';
import { computeFullScgLayout } from './full.ts';
import {
  boxAt,
  buildEffectiveParents,
  buildIncidentPairsMap,
  captureInitialSnapshot,
  computePinnedBounds,
  emptyMutableBox,
  initUnpinnedPairDots,
  mergeBox,
  obstaclesForScope,
  overlapsAny,
  pointsBox,
  scopeDepth,
  snapshotAnchorPointOf,
} from './incrementalHelpers.ts';
import {
  chooseAnchoredTranslation,
  commitSubgraph,
  expandAffectedPinnedContours,
  expandSinglePinnedContour,
  findPinnedAnchors,
  layoutSubgraphGroup,
  splitFreeComponents,
  type IncrementalState,
} from './incrementalSubgraph.ts';
import {
  DEFAULT_COMPONENT_GAP,
  DEFAULT_CONTOUR_PADDING,
  type Box,
  type LayoutOptions,
  type LayoutSnapshot,
} from './types.ts';

function stripPinnedOption(options: LayoutOptions): LayoutOptions {
  return {
    ...(options.layerGapX !== undefined ? { layerGapX: options.layerGapX } : {}),
    ...(options.rowGapY !== undefined ? { rowGapY: options.rowGapY } : {}),
    ...(options.componentGap !== undefined ? { componentGap: options.componentGap } : {}),
    ...(options.contourPadding !== undefined ? { contourPadding: options.contourPadding } : {}),
  };
}

function placeEdgeAttributeSatellite(
  state: IncrementalState,
  node: ScgNode,
  arc: ScgPair,
  hostPairId: string,
  perPairCount: Map<string, number>,
): boolean {
  const { doc, pinnedIds, snapshot, effectiveParent, resolveLabel, placedNodeBoxes, placedContourBoxes } = state;
  const mid = snapshotAnchorPointOf(doc, hostPairId, snapshot);
  if (mid === undefined) return false;
  const ext = nodeExtent(node, resolveLabel);
  const idx = perPairCount.get(hostPairId) ?? 0;
  perPairCount.set(hostPairId, idx + 1);
  const candidates: Point[] = [];
  for (let tier = 0; tier < 5; tier++) {
    const dy = 44 + (idx + tier) * 36;
    candidates.push(
      { x: mid.x, y: mid.y - dy },
      { x: mid.x, y: mid.y + dy },
      { x: mid.x + 68, y: mid.y - dy },
      { x: mid.x - 68, y: mid.y - dy },
      { x: mid.x + 68, y: mid.y + dy },
    );
  }
  const obstacles = obstaclesForScope(
    placedNodeBoxes,
    placedContourBoxes,
    effectiveParent,
    enclosingPinnedContourOf(node.id, effectiveParent, pinnedIds),
  );
  const chosen = candidates.find((pt) => !overlapsAny(boxAt(pt, ext), obstacles, 6, 5)) ?? candidates[0]!;
  snapshot.nodePositions.set(node.id, chosen);
  placedNodeBoxes.push(boxAt(chosen, ext));
  if (!pinnedIds.has(arc.id)) {
    const shape = snapshot.pairShapes.get(arc.id);
    if (shape !== undefined && shape.endDot === 0) shape.endDot = 0.5;
  }
  return true;
}

interface DeferredEdgeSatellite {
  readonly node: ScgNode;
  readonly arc: ScgPair;
  readonly hostPairId: string;
}

function placeUnpinnedSatellites(
  state: IncrementalState,
  unpinnedNodes: readonly ScgNode[],
  perPairCount: Map<string, number>,
): { readonly handledIds: Set<string>; readonly deferredEdgeSats: DeferredEdgeSatellite[] } {
  const {
    doc,
    pinnedIds,
    snapshot,
    effectiveParent,
    busOwner,
    hasBus,
    incidentPairs,
    resolveLabel,
    placedNodeBoxes,
    placedContourBoxes,
  } = state;
  const handledIds = new Set<string>();
  const deferredEdgeSats: DeferredEdgeSatellite[] = [];
  const deferredHostPairIds = new Set<string>();
  const resolveBusId = (id: string): string => busOwner.get(id) ?? id;
  const perLinkCount = new Map<string, number>();

  // Fixed-point pass so arbitrary-depth pair-on-pair chains (e.g. attr2 -> attr1 -> crossPair)
  // classify in dependency order before Step 3 places them.
  let progress = true;
  while (progress) {
    progress = false;
    for (const node of unpinnedNodes) {
      if (handledIds.has(node.id) || isVisibleLink(node) || hasBus.has(node.id)) continue;
      const incident = incidentPairs.get(node.id);
      if (incident === undefined || incident.length !== 1) continue;
      const arc = incident[0]!;
      if (resolveBusId(arc.beginId) !== node.id) continue;
      const targetId = resolveBusId(arc.endId);
      const target = doc.elements.get(targetId);
      if (target === undefined) continue;

      // 1a. Edge-attribute satellite on a pinned pair -> place immediately.
      if (target.kind === 'pair' && pinnedIds.has(target.id)) {
        if (placeEdgeAttributeSatellite(state, node, arc, target.id, perPairCount)) {
          handledIds.add(node.id);
          deferredHostPairIds.add(arc.id);
          progress = true;
        }
        continue;
      }

      // 1b. Edge-attribute satellite on a cross-boundary or satellite-owned pair -> defer in dependency order.
      if (target.kind === 'pair' && !pinnedIds.has(target.id)) {
        const hostBeg = resolveBusId(target.beginId);
        const hostEnd = resolveBusId(target.endId);
        if (
          deferredHostPairIds.has(target.id) ||
          pinnedIds.has(hostBeg) ||
          pinnedIds.has(hostEnd) ||
          handledIds.has(hostBeg) ||
          handledIds.has(hostEnd)
        ) {
          deferredEdgeSats.push({ node, arc, hostPairId: target.id });
          handledIds.add(node.id);
          deferredHostPairIds.add(arc.id);
          progress = true;
          continue;
        }
      }

      // 2. Language-tag satellite (e.g. `lang_ru`) attached to a pinned visible sc-link in the same scope.
      if (
        target.kind === 'node' &&
        pinnedIds.has(target.id) &&
        isVisibleLink(target) &&
        isMembershipArcScType(arc.scType) &&
        (incidentPairs.get(arc.id)?.length ?? 0) === 0 &&
        (effectiveParent.get(node.id) ?? NO_PARENT) === (effectiveParent.get(target.id) ?? NO_PARENT)
      ) {
        const linkPos = snapshot.nodePositions.get(target.id) ?? target.pos;
        const linkBox = estimateLinkBox(target);
        const ext = nodeExtent(node, resolveLabel);
        const idx = perLinkCount.get(target.id) ?? 0;
        perLinkCount.set(target.id, idx + 1);
        const halfW = linkBox.width / 2;
        const halfH = linkBox.height / 2;
        const stepY = 34;
        const candidates: Point[] = [
          { x: linkPos.x - halfW - ext.right - 16, y: linkPos.y + halfH + ext.top + 6 + idx * stepY },
          { x: linkPos.x - halfW - ext.right - 16, y: linkPos.y + idx * stepY },
          { x: linkPos.x - halfW - ext.right - 16, y: linkPos.y - halfH - ext.bottom - 6 - idx * stepY },
          { x: linkPos.x + halfW + ext.left + 16, y: linkPos.y + halfH + ext.top + 6 + idx * stepY },
          { x: linkPos.x + halfW + ext.left + 16, y: linkPos.y + idx * stepY },
          { x: linkPos.x, y: linkPos.y + halfH + ext.top + 18 + idx * stepY },
          { x: linkPos.x, y: linkPos.y - halfH - ext.bottom - 18 - idx * stepY },
        ];
        for (let tier = 1; tier <= 4; tier++) {
          candidates.push(
            { x: linkPos.x - halfW - ext.right - 16 - tier * 48, y: linkPos.y + halfH + ext.top + 6 + idx * stepY },
            { x: linkPos.x, y: linkPos.y + halfH + ext.top + 18 + (idx + tier) * stepY },
          );
        }
        const obstacles = obstaclesForScope(
          placedNodeBoxes,
          placedContourBoxes,
          effectiveParent,
          enclosingPinnedContourOf(node.id, effectiveParent, pinnedIds),
        );
        const chosen = candidates.find((pt) => !overlapsAny(boxAt(pt, ext), obstacles, 6, 5)) ?? candidates[0]!;
        snapshot.nodePositions.set(node.id, chosen);
        placedNodeBoxes.push(boxAt(chosen, ext));
        handledIds.add(node.id);
        progress = true;
      }
    }
  }

  return { handledIds, deferredEdgeSats };
}

function enclosingPinnedContourOf(
  id: string,
  effectiveParent: ReadonlyMap<string, string>,
  pinnedIds: ReadonlySet<string>,
): string {
  let cur = effectiveParent.get(id) ?? NO_PARENT;
  while (cur !== NO_PARENT) {
    if (pinnedIds.has(cur)) return cur;
    cur = effectiveParent.get(cur) ?? NO_PARENT;
  }
  return NO_PARENT;
}

/**
 * Computes an incremental `LayoutSnapshot` without mutating `doc`:
 * preserves every element in `pinnedIds` (expanding pinned contours only if new children enter them),
 * places unpinned satellites & `lang_*` link tags collision-free, anchors new components near their
 * pinned neighbors, and preserves arbitrary pair-on-pair chains in topological order.
 */
export function computeIncrementalLayout(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  options: LayoutOptions = {},
): LayoutSnapshot {
  if (pinnedIds.size === 0) return computeFullScgLayout(doc, options);

  const snapshot = captureInitialSnapshot(doc);
  const unpinnedNodes: ScgNode[] = [];
  const unpinnedContours: ScgContour[] = [];
  for (const el of doc.elements.values()) {
    if (pinnedIds.has(el.id)) continue;
    if (el.kind === 'node') unpinnedNodes.push(el);
    else if (el.kind === 'contour') unpinnedContours.push(el);
  }
  if (unpinnedNodes.length === 0 && unpinnedContours.length === 0) {
    initUnpinnedPairDots(doc, pinnedIds, snapshot);
    return snapshot;
  }

  const effectiveParent = buildEffectiveParents(doc);
  const busOwner = new Map<string, string>();
  const hasBus = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') {
      busOwner.set(el.id, el.ownerId);
      hasBus.add(el.ownerId);
    }
  }
  const incidentPairs = buildIncidentPairsMap(doc, busOwner);
  const resolveLabel = buildDisplayLabelResolver(doc, 'lang_ru', { hideSyntheticSets: true });
  const placedNodeBoxes: Box[] = [];
  const placedContourBoxes = new Map<string, Box>();
  for (const id of pinnedIds) {
    const el = doc.elements.get(id);
    if (el?.kind === 'node') {
      placedNodeBoxes.push(boxAt(snapshot.nodePositions.get(id) ?? el.pos, nodeExtent(el, resolveLabel)));
    } else if (el?.kind === 'contour') {
      const pts = snapshot.contourPoints.get(id) ?? el.points;
      if (pts.length >= 3) placedContourBoxes.set(id, pointsBox(pts));
    }
  }

  const state: IncrementalState = {
    doc,
    pinnedIds,
    snapshot,
    effectiveParent,
    busOwner,
    hasBus,
    incidentPairs,
    resolveLabel,
    placedNodeBoxes,
    placedContourBoxes,
  };

  const perPairCount = new Map<string, number>();
  const { handledIds, deferredEdgeSats } = placeUnpinnedSatellites(state, unpinnedNodes, perPairCount);
  const deferredSatIds = new Set<string>(deferredEdgeSats.map((s) => s.node.id));
  const freeNodes = unpinnedNodes.filter((n) => !handledIds.has(n.id));
  const cleanOptions = stripPinnedOption(options);
  const contourPadding = options.contourPadding ?? DEFAULT_CONTOUR_PADDING;
  const componentGap = options.componentGap ?? DEFAULT_COMPONENT_GAP;

  const byPinnedContour = new Map<string, Set<string>>();
  const addFree = (id: string): void => {
    const hostContour = enclosingPinnedContourOf(id, effectiveParent, pinnedIds);
    let set = byPinnedContour.get(hostContour);
    if (set === undefined) {
      set = new Set<string>();
      byPinnedContour.set(hostContour, set);
    }
    set.add(id);
  };
  for (const c of unpinnedContours) addFree(c.id);
  for (const n of freeNodes) addFree(n.id);

  const pinnedBox = computePinnedBounds(doc, pinnedIds, snapshot, resolveLabel);
  const runningGlobalBox = emptyMutableBox();
  mergeBox(runningGlobalBox, pinnedBox);

  // 1. Lay out free items inside pinned contours bottom-up (deepest first), expanding each inner
  //    contour immediately so enclosing parent contours lay out around the expanded inner bounds.
  const pinnedContourScopes = [...byPinnedContour.keys()]
    .filter((id) => id !== NO_PARENT)
    .sort((a, b) => scopeDepth(b, effectiveParent) - scopeDepth(a, effectiveParent));

  for (const hostContourId of pinnedContourScopes) {
    const scopeItems = byPinnedContour.get(hostContourId)!;
    const contour = doc.elements.get(hostContourId);
    const contourBox = pointsBox(
      snapshot.contourPoints.get(hostContourId) ?? (contour?.kind === 'contour' ? contour.points : []),
    );
    const existingInside = emptyMutableBox();
    for (const el of doc.elements.values()) {
      if ((effectiveParent.get(el.id) ?? NO_PARENT) !== hostContourId) continue;
      if (!pinnedIds.has(el.id) && (!handledIds.has(el.id) || deferredSatIds.has(el.id))) continue;
      if (el.kind === 'node') {
        mergeBox(existingInside, boxAt(snapshot.nodePositions.get(el.id) ?? el.pos, nodeExtent(el, resolveLabel)));
      } else if (el.kind === 'contour') {
        mergeBox(existingInside, pointsBox(snapshot.contourPoints.get(el.id) ?? el.points));
      }
    }

    const components = splitFreeComponents(state, scopeItems);
    let cursorX = Number.isFinite(existingInside.maxX) ? existingInside.maxX + 64 : contourBox.minX + contourPadding;
    const baseY = Number.isFinite(existingInside.minY) ? existingInside.minY : contourBox.minY + contourPadding + 16;

    for (const comp of components) {
      const laid = layoutSubgraphGroup(doc, pinnedIds, comp, effectiveParent, cleanOptions);
      const { anchors, outFromPinned, inToPinned } = findPinnedAnchors(state, comp, hostContourId);
      const obstacles = obstaclesForScope(placedNodeBoxes, placedContourBoxes, effectiveParent, hostContourId);
      const offset =
        anchors.length > 0
          ? chooseAnchoredTranslation(laid.bbox, anchors, outFromPinned >= inToPinned, obstacles, cursorX)
          : { x: cursorX - laid.bbox.minX, y: baseY - laid.bbox.minY };
      const placed = commitSubgraph(state, laid, offset.x, offset.y);
      cursorX = Math.max(cursorX, placed.maxX + componentGap);
      mergeBox(runningGlobalBox, placed);
    }
    const expandedBox = expandSinglePinnedContour(state, hostContourId, contourPadding);
    if (expandedBox !== null) mergeBox(runningGlobalBox, expandedBox);
  }

  // 2. Lay out root-level free components, anchoring connected components near their pinned neighbors
  //    while treating all pinned/placed contours as obstacles.
  const rootItems = byPinnedContour.get(NO_PARENT);
  if (rootItems !== undefined && rootItems.size > 0) {
    const components = splitFreeComponents(state, rootItems);
    for (const comp of components) {
      const laid = layoutSubgraphGroup(doc, pinnedIds, comp, effectiveParent, cleanOptions);
      const { anchors, outFromPinned, inToPinned } = findPinnedAnchors(state, comp);
      const fallbackRightX = runningGlobalBox.maxX + 96;
      const obstacles = obstaclesForScope(placedNodeBoxes, placedContourBoxes, effectiveParent, NO_PARENT);
      const offset =
        anchors.length > 0
          ? chooseAnchoredTranslation(laid.bbox, anchors, outFromPinned >= inToPinned, obstacles, fallbackRightX)
          : { x: fallbackRightX - laid.bbox.minX, y: pinnedBox.minY - laid.bbox.minY };
      const placed = commitSubgraph(state, laid, offset.x, offset.y);
      mergeBox(runningGlobalBox, placed);
    }
  }

  // 3. Place deferred edge-attribute satellites targeting cross-boundary / chained pairs in dependency order.
  for (const sat of deferredEdgeSats) {
    placeEdgeAttributeSatellite(state, sat.node, sat.arc, sat.hostPairId, perPairCount);
  }

  // 4. Final bottom-up auto-expansion for any pinned contour that received satellites or deferred descendants.
  expandAffectedPinnedContours(state, contourPadding);
  initUnpinnedPairDots(doc, pinnedIds, snapshot);

  return snapshot;
}
