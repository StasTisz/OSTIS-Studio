/*
 * Component partitioning, topological subgraph cloning (including pair-on-pair chains),
 * and neighbor-anchored placement helpers for `computeIncrementalLayout`.
 */

import { NO_PARENT, createBus, createContour, createDocument, createNode, createPair } from '../../core/document.ts';
import {
  buildDisplayLabelResolver,
  copyInferredScType,
  type Point,
  type ScgContour,
  type ScgDocument,
  type ScgElement,
  type ScgNode,
  type ScgPair,
} from '../../core/model.ts';
import { computeFullScgLayout } from './full.ts';
import {
  boxAt,
  computeTempSnapshotBounds,
  overlapsAny,
  pointsBox,
  sanitizeDot,
  sanitizePoint,
  sanitizePoints,
  shiftBox,
  snapshotAnchorPointOf,
} from './incrementalHelpers.ts';
import { nodeExtent } from './context.ts';
import type { Box, LayoutOptions, LayoutSnapshot } from './types.ts';

const FALLBACK_CONTOUR_POINTS: readonly Point[] = [
  { x: 0, y: 0 },
  { x: 160, y: 0 },
  { x: 160, y: 100 },
  { x: 0, y: 100 },
];
const FALLBACK_BUS_POINTS: readonly Point[] = [
  { x: 0, y: 0 },
  { x: 0, y: 56 },
];

/** Shared read/write state passed across incremental layout helpers. */
export interface IncrementalState {
  readonly doc: ScgDocument;
  readonly pinnedIds: ReadonlySet<string>;
  readonly snapshot: LayoutSnapshot;
  readonly effectiveParent: ReadonlyMap<string, string>;
  readonly busOwner: ReadonlyMap<string, string>;
  readonly hasBus: ReadonlySet<string>;
  readonly incidentPairs: ReadonlyMap<string, readonly ScgPair[]>;
  readonly resolveLabel: (el: ScgElement) => string;
  readonly placedNodeBoxes: Box[];
  readonly placedContourBoxes: Map<string, Box>;
}

/** Result of laying out one isolated unpinned subgraph in a temporary document. */
export interface SubgraphLayout {
  readonly tempDoc: ScgDocument;
  readonly snap: LayoutSnapshot;
  readonly tempToOrig: ReadonlyMap<string, string>;
  readonly bbox: Box;
}

/** Maps a free element id to its top-most free representative inside `freeItemSet`. */
function topFreeUnitOf(
  id: string,
  effectiveParent: ReadonlyMap<string, string>,
  freeItemSet: ReadonlySet<string>,
): string {
  let cur = id;
  for (;;) {
    const parent = effectiveParent.get(cur) ?? NO_PARENT;
    if (parent === NO_PARENT || !freeItemSet.has(parent)) return cur;
    cur = parent;
  }
}

/** Splits free items within one scope into connected components via unpinned edges (including pair-on-pair). */
export function splitFreeComponents(
  state: IncrementalState,
  itemIds: ReadonlySet<string>,
): ReadonlyArray<ReadonlySet<string>> {
  const { doc, effectiveParent, busOwner } = state;
  const resolveBusId = (id: string): string => busOwner.get(id) ?? id;

  const unitsByRep = new Map<string, Set<string>>();
  for (const id of itemIds) {
    const rep = topFreeUnitOf(id, effectiveParent, itemIds);
    let members = unitsByRep.get(rep);
    if (members === undefined) {
      members = new Set<string>();
      unitsByRep.set(rep, members);
    }
    members.add(id);
  }

  const adj = new Map<string, Set<string>>();
  for (const rep of unitsByRep.keys()) adj.set(rep, new Set<string>());

  const resolveEndpointReps = (rawId: string, seen = new Set<string>()): string[] => {
    const id = resolveBusId(rawId);
    if (seen.has(id)) return [];
    seen.add(id);
    if (itemIds.has(id)) return [topFreeUnitOf(id, effectiveParent, itemIds)];
    const el = doc.elements.get(id);
    if (el?.kind === 'pair') {
      return [...resolveEndpointReps(el.beginId, seen), ...resolveEndpointReps(el.endId, seen)];
    }
    return [];
  };

  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const leftReps = resolveEndpointReps(el.beginId);
    const rightReps = resolveEndpointReps(el.endId);
    for (const a of leftReps) {
      for (const b of rightReps) {
        if (a !== b) {
          adj.get(a)?.add(b);
          adj.get(b)?.add(a);
        }
      }
    }
  }

  const visited = new Set<string>();
  const components: Set<string>[] = [];
  for (const rep of unitsByRep.keys()) {
    if (visited.has(rep)) continue;
    const comp = new Set<string>();
    const queue = [rep];
    visited.add(rep);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const member of unitsByRep.get(cur) ?? []) comp.add(member);
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    components.push(comp);
  }
  return components;
}

/** Clones `compIds` (including topological multi-pass pair-on-pair chains) into `tempDoc` and lays it out. */
export function layoutSubgraphGroup(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  compIds: ReadonlySet<string>,
  effectiveParent: ReadonlyMap<string, string>,
  cleanOptions: LayoutOptions,
): SubgraphLayout {
  const tempDoc = createDocument();
  const origToTemp = new Map<string, string>();
  const tempToOrig = new Map<string, string>();

  const compContours: ScgContour[] = [];
  const compNodes: ScgNode[] = [];
  for (const id of compIds) {
    const el = doc.elements.get(id);
    if (el?.kind === 'contour') compContours.push(el);
    else if (el?.kind === 'node') compNodes.push(el);
  }

  // 1. Clone contours parent-before-child; if parent is outside `compIds`, root it in `tempDoc`.
  const createdContours = new Set<string>();
  let contourProgress = true;
  while (createdContours.size < compContours.length && contourProgress) {
    contourProgress = false;
    for (const c of compContours) {
      if (createdContours.has(c.id)) continue;
      const effParent = effectiveParent.get(c.id) ?? NO_PARENT;
      const inCompParent = compIds.has(effParent) && effParent !== c.id;
      if (inCompParent && !createdContours.has(effParent)) continue;
      const tempParent = inCompParent ? (origToTemp.get(effParent) ?? NO_PARENT) : NO_PARENT;
      const cloned = createContour(tempDoc, {
        systemIdtf: c.systemIdtf,
        mainIdtfs: { ...c.mainIdtfs },
        parentId: tempParent,
        points: sanitizePoints(c.points, 3, FALLBACK_CONTOUR_POINTS),
      });
      origToTemp.set(c.id, cloned.id);
      tempToOrig.set(cloned.id, c.id);
      createdContours.add(c.id);
      contourProgress = true;
    }
  }

  // 2. Clone nodes in `compIds`.
  for (const n of compNodes) {
    const effParent = effectiveParent.get(n.id) ?? NO_PARENT;
    const tempParent = compIds.has(effParent) ? (origToTemp.get(effParent) ?? NO_PARENT) : NO_PARENT;
    const cloned = createNode(tempDoc, {
      scType: n.scType,
      ...copyInferredScType(n),
      systemIdtf: n.systemIdtf,
      mainIdtfs: { ...n.mainIdtfs },
      content: { ...n.content },
      parentId: tempParent,
      pos: sanitizePoint(n.pos),
    });
    origToTemp.set(n.id, cloned.id);
    tempToOrig.set(cloned.id, n.id);
  }

  // 3. Clone unpinned buses owned by cloned nodes.
  for (const el of doc.elements.values()) {
    if (el.kind !== 'bus' || pinnedIds.has(el.id)) continue;
    const tempOwner = origToTemp.get(el.ownerId);
    if (tempOwner === undefined) continue;
    const clonedBus = createBus(tempDoc, {
      ownerId: tempOwner,
      parentId: origToTemp.get(effectiveParent.get(el.id) ?? NO_PARENT) ?? NO_PARENT,
      points: sanitizePoints(el.points, 2, FALLBACK_BUS_POINTS),
    });
    origToTemp.set(el.id, clonedBus.id);
    tempToOrig.set(clonedBus.id, el.id);
  }

  // 4. Clone unpinned pairs iteratively in topological order so pair-on-pair chains never drop.
  const candidatePairs: ScgPair[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind === 'pair' && !pinnedIds.has(el.id)) candidatePairs.push(el);
  }
  const clonedPairs = new Set<string>();
  let pairProgress = true;
  while (pairProgress) {
    pairProgress = false;
    for (const el of candidatePairs) {
      if (clonedPairs.has(el.id)) continue;
      const tBeg = origToTemp.get(el.beginId);
      const tEnd = origToTemp.get(el.endId);
      if (tBeg === undefined || tEnd === undefined) continue;
      const clonedPair = createPair(tempDoc, {
        scType: el.scType,
        beginId: tBeg,
        endId: tEnd,
        parentId: origToTemp.get(effectiveParent.get(el.id) ?? NO_PARENT) ?? NO_PARENT,
        points: sanitizePoints(el.points, 0, []),
        beginDot: sanitizeDot(el.beginDot),
        endDot: sanitizeDot(el.endDot),
      });
      origToTemp.set(el.id, clonedPair.id);
      tempToOrig.set(clonedPair.id, el.id);
      clonedPairs.add(el.id);
      pairProgress = true;
    }
  }

  const snap = computeFullScgLayout(tempDoc, cleanOptions);
  const resolveTempLabel = buildDisplayLabelResolver(tempDoc, 'lang_ru', { hideSyntheticSets: true });
  const bbox = computeTempSnapshotBounds(tempDoc, snap, resolveTempLabel);
  return { tempDoc, snap, tempToOrig, bbox };
}

/** Finds pinned neighbor anchor positions connected to `compIds` (and net direction from pinned -> comp). */
export function findPinnedAnchors(
  state: IncrementalState,
  compIds: ReadonlySet<string>,
  restrictScopeContourId?: string,
): { readonly anchors: readonly Point[]; readonly outFromPinned: number; readonly inToPinned: number } {
  const { doc, pinnedIds, snapshot, effectiveParent, busOwner } = state;
  const resolveBusId = (id: string): string => busOwner.get(id) ?? id;
  const anchorIds = new Set<string>();
  let outFromPinned = 0;
  let inToPinned = 0;

  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const beg = resolveBusId(el.beginId);
    const end = resolveBusId(el.endId);
    const begInComp = compIds.has(beg);
    const endInComp = compIds.has(end);
    if (begInComp === endInComp) continue;
    const pinnedEnd = begInComp ? end : beg;
    if (!pinnedIds.has(pinnedEnd)) continue;
    if (
      restrictScopeContourId !== undefined &&
      (effectiveParent.get(pinnedEnd) ?? NO_PARENT) !== restrictScopeContourId
    ) {
      continue;
    }
    anchorIds.add(pinnedEnd);
    if (endInComp) outFromPinned++;
    else inToPinned++;
  }

  const anchors: Point[] = [];
  for (const id of anchorIds) {
    const pt = snapshotAnchorPointOf(doc, id, snapshot);
    if (pt !== undefined) anchors.push(pt);
  }
  return { anchors, outFromPinned, inToPinned };
}

/** Chooses a collision-free translation `(dx, dy)` for a subgraph anchored around `anchors`. */
export function chooseAnchoredTranslation(
  bbox: Box,
  anchors: readonly Point[],
  preferRight: boolean,
  placedBoxes: readonly Box[],
  fallbackRightX: number,
): Point {
  let cx = 0;
  let cy = 0;
  for (const p of anchors) {
    cx += p.x;
    cy += p.y;
  }
  cx /= anchors.length;
  cy /= anchors.length;
  const w = bbox.maxX - bbox.minX;
  const h = bbox.maxY - bbox.minY;

  const sideOrder: readonly (readonly [number, number])[] = preferRight
    ? [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
        [1, 1],
        [1, -1],
        [-1, 1],
        [-1, -1],
      ]
    : [
        [-1, 0],
        [0, 1],
        [1, 0],
        [0, -1],
        [-1, 1],
        [-1, -1],
        [1, 1],
        [1, -1],
      ];

  for (const gap of [96, 152, 216, 300]) {
    for (const [sx, sy] of sideOrder) {
      const targetMinX = sx > 0 ? cx + gap : sx < 0 ? cx - gap - w : cx - w / 2;
      const targetMinY = sy > 0 ? cy + gap : sy < 0 ? cy - gap - h : cy - h / 2;
      const dx = targetMinX - bbox.minX;
      const dy = targetMinY - bbox.minY;
      if (!overlapsAny(shiftBox(bbox, dx, dy), placedBoxes, 16, 16)) {
        return { x: dx, y: dy };
      }
    }
  }
  return { x: fallbackRightX - bbox.minX, y: cy - h / 2 - bbox.minY };
}

/** Writes a translated `SubgraphLayout` into `state.snapshot` and registers placed node/contour obstacles. */
export function commitSubgraph(state: IncrementalState, layout: SubgraphLayout, dx: number, dy: number): Box {
  const { doc, snapshot, resolveLabel, placedNodeBoxes, placedContourBoxes } = state;
  for (const [tempId, pos] of layout.snap.nodePositions) {
    const origId = layout.tempToOrig.get(tempId);
    if (origId === undefined) continue;
    const orig = doc.elements.get(origId);
    if (orig?.kind !== 'node') continue;
    const nextPos = { x: pos.x + dx, y: pos.y + dy };
    snapshot.nodePositions.set(origId, nextPos);
    placedNodeBoxes.push(boxAt(nextPos, nodeExtent(orig, resolveLabel)));
  }
  for (const [tempId, pts] of layout.snap.contourPoints) {
    const origId = layout.tempToOrig.get(tempId);
    if (origId === undefined) continue;
    const shifted = pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    snapshot.contourPoints.set(origId, shifted);
    placedContourBoxes.set(origId, pointsBox(shifted));
  }
  for (const [tempId, pts] of layout.snap.busPoints) {
    const origId = layout.tempToOrig.get(tempId);
    if (origId !== undefined) {
      snapshot.busPoints.set(
        origId,
        pts.map((p) => ({ x: p.x + dx, y: p.y + dy })),
      );
    }
  }
  for (const [tempId, shape] of layout.snap.pairShapes) {
    const origId = layout.tempToOrig.get(tempId);
    if (origId !== undefined) {
      snapshot.pairShapes.set(origId, {
        points: shape.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
        beginDot: shape.beginDot,
        endDot: shape.endDot,
      });
    }
  }
  return shiftBox(layout.bbox, dx, dy);
}

const DEFAULT_UNPINNED_BUS_LENGTH = 56;

/** Anchors unpinned buses owned by pinned nodes onto their owner's position and spreads attached `dot === 0` pairs. */
export function positionUnpinnedBusesOnPinnedOwners(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  snapshot: LayoutSnapshot,
): void {
  for (const el of doc.elements.values()) {
    if (el.kind !== 'bus' || pinnedIds.has(el.id) || !pinnedIds.has(el.ownerId)) continue;
    const owner = doc.elements.get(el.ownerId);
    if (owner?.kind !== 'node') continue;
    const ownerPos = snapshot.nodePositions.get(owner.id) ?? owner.pos;
    const allFinite = el.points.length >= 2 && el.points.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
    let totalLen = 0;
    if (allFinite) {
      for (let i = 1; i < el.points.length; i++) {
        const prev = el.points[i - 1]!;
        const curr = el.points[i]!;
        totalLen += Math.hypot(curr.x - prev.x, curr.y - prev.y);
      }
    }
    let nextPts: Point[];
    if (allFinite && totalLen >= 1e-3) {
      const first = el.points[0]!;
      const dx = ownerPos.x - first.x;
      const dy = ownerPos.y - first.y;
      nextPts = el.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
      nextPts[0] = { x: ownerPos.x, y: ownerPos.y };
    } else {
      nextPts = [
        { x: ownerPos.x, y: ownerPos.y },
        { x: ownerPos.x, y: ownerPos.y + DEFAULT_UNPINNED_BUS_LENGTH },
      ];
    }
    snapshot.busPoints.set(el.id, nextPts);

    const attached: { readonly pairId: string; readonly side: 'begin' | 'end' }[] = [];
    for (const candidate of doc.elements.values()) {
      if (candidate.kind !== 'pair' || pinnedIds.has(candidate.id)) continue;
      const shape = snapshot.pairShapes.get(candidate.id);
      if (shape === undefined) continue;
      if (candidate.beginId === el.id && shape.beginDot === 0) {
        attached.push({ pairId: candidate.id, side: 'begin' });
      }
      if (candidate.endId === el.id && shape.endDot === 0) {
        attached.push({ pairId: candidate.id, side: 'end' });
      }
    }
    const segCount = Math.max(1, nextPts.length - 1);
    for (let i = 0; i < attached.length; i++) {
      const entry = attached[i]!;
      const shape = snapshot.pairShapes.get(entry.pairId);
      if (shape === undefined) continue;
      const dot = ((i + 1) / (attached.length + 1)) * segCount;
      if (entry.side === 'begin') shape.beginDot = dot;
      else shape.endDot = dot;
    }
  }
}
