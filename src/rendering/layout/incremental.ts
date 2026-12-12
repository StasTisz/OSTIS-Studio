/*
 * Incremental SCg auto-layout (`pinnedIds`): leaves elements restored from
 * `@ostis-studio-layout:v1` untouched and lays out only newly added elements (such as
 * constructs manually appended to an `.scs` file in a text editor).
 */

import { NO_PARENT, createBus, createContour, createDocument, createNode, createPair } from '../../core/document.ts';
import {
  copyInferredScType,
  type Point,
  type ScgContour,
  type ScgDocument,
  type ScgNode,
  type ScgPair,
} from '../../core/model.ts';
import type { Box, LayoutOptions, LayoutSnapshot } from './types.ts';

type LayoutRunner = (doc: ScgDocument, options: LayoutOptions) => LayoutSnapshot;

function emptyBox(): Box {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

function expandBox(
  box: { minX: number; minY: number; maxX: number; maxY: number },
  x: number,
  y: number,
  padX = 0,
  padY = 0,
): void {
  if (x - padX < box.minX) box.minX = x - padX;
  if (x + padX > box.maxX) box.maxX = x + padX;
  if (y - padY < box.minY) box.minY = y - padY;
  if (y + padY > box.maxY) box.maxY = y + padY;
}

function computePinnedBounds(doc: ScgDocument, pinnedIds: ReadonlySet<string>): Box {
  const box = { ...emptyBox() };
  for (const id of pinnedIds) {
    const el = doc.elements.get(id);
    if (el === undefined) continue;
    if (el.kind === 'node') {
      expandBox(box, el.pos.x, el.pos.y, 48, 28);
    } else if (el.kind === 'contour') {
      for (const p of el.points) expandBox(box, p.x, p.y);
    } else if (el.kind === 'bus') {
      for (const p of el.points) expandBox(box, p.x, p.y, 8, 8);
    } else if (el.kind === 'pair') {
      for (const p of el.points) expandBox(box, p.x, p.y, 8, 8);
    }
  }
  return Number.isFinite(box.minX) ? box : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

function anchorPointOf(doc: ScgDocument, id: string): Point | undefined {
  const el = doc.elements.get(id);
  if (el === undefined) return undefined;
  if (el.kind === 'node') return el.pos;
  if (el.kind === 'bus' || el.kind === 'contour') {
    if (el.points.length === 0) return undefined;
    let sx = 0;
    let sy = 0;
    for (const p of el.points) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / el.points.length, y: sy / el.points.length };
  }
  if (el.points.length > 0) return el.points[Math.floor(el.points.length / 2)];
  const a = anchorPointOf(doc, el.beginId);
  const b = anchorPointOf(doc, el.endId);
  if (a === undefined || b === undefined) return a ?? b;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function placeUnpinnedSatellites(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  unpinnedNodes: readonly ScgNode[],
): Set<string> {
  const handledIds = new Set<string>();
  const incidentPairsByNode = new Map<string, ScgPair[]>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    for (const endId of [el.beginId, el.endId]) {
      let list = incidentPairsByNode.get(endId);
      if (list === undefined) {
        list = [];
        incidentPairsByNode.set(endId, list);
      }
      list.push(el);
    }
  }

  const perTargetCount = new Map<string, number>();
  for (const node of unpinnedNodes) {
    const incident = incidentPairsByNode.get(node.id);
    if (incident === undefined || incident.length !== 1) continue;
    const arc = incident[0]!;
    if (arc.beginId !== node.id) continue;
    const host = doc.elements.get(arc.endId);
    if (host?.kind !== 'pair' || !pinnedIds.has(host.id)) continue;
    const mid = anchorPointOf(doc, host.id);
    if (mid === undefined) continue;
    const idx = perTargetCount.get(host.id) ?? 0;
    perTargetCount.set(host.id, idx + 1);
    node.pos = { x: mid.x, y: mid.y - 44 - idx * 36 };
    handledIds.add(node.id);
  }
  return handledIds;
}

function snapshotBounds(tempDoc: ScgDocument, snap: LayoutSnapshot, filter: (origTempId: string) => boolean): Box {
  const box = { ...emptyBox() };
  for (const [id, pos] of snap.nodePositions) {
    if (!filter(id)) continue;
    expandBox(box, pos.x, pos.y, 48, 24);
  }
  for (const [id, pts] of snap.contourPoints) {
    if (!filter(id)) continue;
    for (const p of pts) expandBox(box, p.x, p.y);
  }
  for (const [id, el] of tempDoc.elements) {
    if (!filter(id)) continue;
    if (el.kind === 'node' && !snap.nodePositions.has(id)) expandBox(box, el.pos.x, el.pos.y, 48, 24);
  }
  return Number.isFinite(box.minX) ? box : { minX: 0, minY: 0, maxX: 120, maxY: 80 };
}

/**
 * Incrementally lays out only unpinned elements while keeping `pinnedIds` (e.g. elements restored
 * from `@ostis-studio-layout:v1`) fixed in place, positioning new satellites and free subgraphs nearby.
 */
export function layoutIncremental(
  doc: ScgDocument,
  pinnedIds: ReadonlySet<string>,
  options: LayoutOptions,
  runLayout: LayoutRunner,
): void {
  const unpinnedNodes: ScgNode[] = [];
  const unpinnedContours: ScgContour[] = [];
  for (const el of doc.elements.values()) {
    if (pinnedIds.has(el.id)) continue;
    if (el.kind === 'node') unpinnedNodes.push(el);
    else if (el.kind === 'contour') unpinnedContours.push(el);
  }
  if (unpinnedNodes.length === 0 && unpinnedContours.length === 0) return;

  const handledSatIds = placeUnpinnedSatellites(doc, pinnedIds, unpinnedNodes);
  const freeNodes = unpinnedNodes.filter((n) => !handledSatIds.has(n.id));
  if (freeNodes.length === 0 && unpinnedContours.length === 0) return;

  const freeSet = new Set<string>([...freeNodes.map((n) => n.id), ...unpinnedContours.map((c) => c.id)]);
  const tempDoc = createDocument();
  const origToTemp = new Map<string, string>();
  const tempToOrig = new Map<string, string>();

  // Clone unpinned contours parent-first; if parent is pinned, treat as root inside tempDoc.
  const createdContours = new Set<string>();
  let progress = true;
  while (createdContours.size < unpinnedContours.length && progress) {
    progress = false;
    for (const c of unpinnedContours) {
      if (createdContours.has(c.id)) continue;
      const inUnpinnedParent = freeSet.has(c.parentId) && c.parentId !== c.id;
      if (inUnpinnedParent && !createdContours.has(c.parentId)) continue;
      const tempParent = inUnpinnedParent ? (origToTemp.get(c.parentId) ?? NO_PARENT) : NO_PARENT;
      const cloned = createContour(tempDoc, {
        systemIdtf: c.systemIdtf,
        mainIdtfs: { ...c.mainIdtfs },
        parentId: tempParent,
        points: c.points.map((p) => ({ x: p.x, y: p.y })),
      });
      origToTemp.set(c.id, cloned.id);
      tempToOrig.set(cloned.id, c.id);
      createdContours.add(c.id);
      progress = true;
    }
  }

  for (const n of freeNodes) {
    const tempParent = freeSet.has(n.parentId) ? (origToTemp.get(n.parentId) ?? NO_PARENT) : NO_PARENT;
    const cloned = createNode(tempDoc, {
      scType: n.scType,
      ...copyInferredScType(n),
      systemIdtf: n.systemIdtf,
      mainIdtfs: { ...n.mainIdtfs },
      content: { ...n.content },
      parentId: tempParent,
      pos: { x: n.pos.x, y: n.pos.y },
    });
    origToTemp.set(n.id, cloned.id);
    tempToOrig.set(cloned.id, n.id);
  }

  for (const el of doc.elements.values()) {
    if (el.kind === 'bus' && !pinnedIds.has(el.id)) {
      const tempOwner = origToTemp.get(el.ownerId);
      if (tempOwner === undefined) continue;
      const clonedBus = createBus(tempDoc, {
        ownerId: tempOwner,
        parentId: origToTemp.get(el.parentId) ?? NO_PARENT,
        points: el.points.map((p) => ({ x: p.x, y: p.y })),
      });
      origToTemp.set(el.id, clonedBus.id);
      tempToOrig.set(clonedBus.id, el.id);
    }
  }

  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair' || pinnedIds.has(el.id)) continue;
    const tBeg = origToTemp.get(el.beginId);
    const tEnd = origToTemp.get(el.endId);
    if (tBeg === undefined || tEnd === undefined) continue;
    const clonedPair = createPair(tempDoc, {
      scType: el.scType,
      beginId: tBeg,
      endId: tEnd,
      parentId: origToTemp.get(el.parentId) ?? NO_PARENT,
      points: el.points.map((p) => ({ x: p.x, y: p.y })),
      beginDot: el.beginDot,
      endDot: el.endDot,
    });
    origToTemp.set(el.id, clonedPair.id);
    tempToOrig.set(clonedPair.id, el.id);
  }

  const cleanOptions: LayoutOptions = {
    ...(options.layerGapX !== undefined ? { layerGapX: options.layerGapX } : {}),
    ...(options.rowGapY !== undefined ? { rowGapY: options.rowGapY } : {}),
    ...(options.componentGap !== undefined ? { componentGap: options.componentGap } : {}),
    ...(options.contourPadding !== undefined ? { contourPadding: options.contourPadding } : {}),
  };
  const snap = runLayout(tempDoc, cleanOptions);
  const pinnedBox = computePinnedBounds(doc, pinnedIds);
  const newBox = snapshotBounds(tempDoc, snap, () => true);
  const dx = pinnedBox.maxX + 96 - newBox.minX;
  const dy = pinnedBox.minY - newBox.minY;

  for (const [tempId, pos] of snap.nodePositions) {
    const orig = doc.elements.get(tempToOrig.get(tempId) ?? '');
    if (orig?.kind === 'node') orig.pos = { x: pos.x + dx, y: pos.y + dy };
  }
  for (const [tempId, pts] of snap.contourPoints) {
    const orig = doc.elements.get(tempToOrig.get(tempId) ?? '');
    if (orig?.kind === 'contour') orig.points = pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  }
  for (const [tempId, pts] of snap.busPoints) {
    const orig = doc.elements.get(tempToOrig.get(tempId) ?? '');
    if (orig?.kind === 'bus') orig.points = pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  }
  for (const [tempId, shape] of snap.pairShapes) {
    const orig = doc.elements.get(tempToOrig.get(tempId) ?? '');
    if (orig?.kind === 'pair') {
      orig.points = shape.points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
      orig.beginDot = shape.beginDot;
      orig.endDot = shape.endDot;
    }
  }
}
