/*
 * Restores `@ostis-studio-layout:v1` geometry onto a freshly built `ScgDocument`:
 * matches contours, named/link/set/anonymous nodes (`layoutImportKeys.ts`), spawns saved
 * visual clones and buses, rewires edges to exact clones/buses, restores waypoints and
 * dot-balances, and returns `restoredIds` so incremental auto-layout preserves saved geometry.
 */

import { NO_PARENT, createBus, createNode } from '../../core/document.ts';
import { copyInferredScType, type ScgBus, type ScgDocument, type ScgNode, type ScgPair } from '../../core/model.ts';
import {
  assignNodeLayoutKeys,
  computeContourKeys,
  partitionPairsAndAttrs,
  type PartitionedPairs,
} from './layoutImportKeys.ts';
import {
  buildAttrEdgeKey,
  buildEdgeSemanticKey,
  type LayoutEdgeEntry,
  type LayoutPoint,
  type ScsLayoutBlockV1,
} from './layoutSchema.ts';

function clonePoints(pts: readonly LayoutPoint[]): { x: number; y: number }[] {
  return pts.map((p) => ({ x: p.x, y: p.y }));
}

function restoreContourPolygons(
  doc: ScgDocument,
  contourKeyById: ReadonlyMap<string, string>,
  layout: ScsLayoutBlockV1,
  restoredIds: Set<string>,
): void {
  for (const el of doc.elements.values()) {
    if (el.kind !== 'contour') continue;
    const cKey = contourKeyById.get(el.id);
    if (cKey === undefined) continue;
    const entry = layout.contours?.[cKey];
    if (entry !== undefined && entry.points.length >= 3) {
      el.points = clonePoints(entry.points);
      restoredIds.add(el.id);
    }
  }
}

function restoreNodesAndAliases(
  doc: ScgDocument,
  allNodes: readonly ScgNode[],
  nodeKeyById: ReadonlyMap<string, string>,
  layout: ScsLayoutBlockV1,
  restoredIds: Set<string>,
): Map<string, ScgNode[]> {
  const nodeVariantsByKey = new Map<string, ScgNode[]>();
  for (const node of allNodes) {
    const key = nodeKeyById.get(node.id);
    if (key === undefined) continue;
    const entry = layout.nodes[key];
    if (entry === undefined) continue;
    node.pos = { x: entry.x, y: entry.y };
    restoredIds.add(node.id);
    const variants: ScgNode[] = [node];
    for (const aliasPt of entry.aliases ?? []) {
      const clone = createNode(doc, {
        scType: node.scType,
        ...copyInferredScType(node),
        visualAliasOfId: node.id,
        systemIdtf: node.systemIdtf,
        mainIdtfs: { ...node.mainIdtfs },
        content: { ...node.content },
        parentId: node.parentId,
        pos: { x: aliasPt.x, y: aliasPt.y },
      });
      restoredIds.add(clone.id);
      variants.push(clone);
    }
    nodeVariantsByKey.set(key, variants);
  }
  return nodeVariantsByKey;
}

function restoreBuses(
  doc: ScgDocument,
  nodeVariantsByKey: ReadonlyMap<string, ScgNode[]>,
  layout: ScsLayoutBlockV1,
  restoredIds: Set<string>,
): (ScgBus | undefined)[] {
  const createdBuses: (ScgBus | undefined)[] = [];
  for (const busEntry of layout.buses ?? []) {
    const variants = nodeVariantsByKey.get(busEntry.owner);
    const owner = variants?.[busEntry.aliasIndex ?? 0];
    if (owner === undefined) {
      createdBuses.push(undefined);
      continue;
    }
    const bus = createBus(doc, {
      ownerId: owner.id,
      parentId: owner.parentId,
      points: clonePoints(busEntry.points),
    });
    createdBuses.push(bus);
    restoredIds.add(bus.id);
  }
  return createdBuses;
}

function applyEdgeLayoutEntry(
  pair: ScgPair,
  srcKey: string,
  dstKey: string,
  entry: LayoutEdgeEntry,
  nodeVariantsByKey: ReadonlyMap<string, ScgNode[]>,
  createdBuses: readonly (ScgBus | undefined)[],
  restoredIds: Set<string>,
): void {
  const beginBus = entry.beginBus !== undefined ? createdBuses[entry.beginBus] : undefined;
  if (beginBus !== undefined) pair.beginId = beginBus.id;
  else if (entry.beginAlias !== undefined) {
    const clone = nodeVariantsByKey.get(srcKey)?.[entry.beginAlias];
    if (clone !== undefined) pair.beginId = clone.id;
  }

  const endBus = entry.endBus !== undefined ? createdBuses[entry.endBus] : undefined;
  if (endBus !== undefined) pair.endId = endBus.id;
  else if (entry.endAlias !== undefined) {
    const clone = nodeVariantsByKey.get(dstKey)?.[entry.endAlias];
    if (clone !== undefined) pair.endId = clone.id;
  }

  if (entry.points !== undefined) pair.points = clonePoints(entry.points);
  if (entry.beginDot !== undefined) pair.beginDot = entry.beginDot;
  if (entry.endDot !== undefined) pair.endDot = entry.endDot;
  restoredIds.add(pair.id);
}

function restoreEdgesAndAttrArcs(
  doc: ScgDocument,
  pairs: PartitionedPairs,
  nodeKeyById: ReadonlyMap<string, string>,
  contourKeyById: ReadonlyMap<string, string>,
  nodeVariantsByKey: ReadonlyMap<string, ScgNode[]>,
  createdBuses: readonly (ScgBus | undefined)[],
  scopeKeyOf: (parentId: string) => string,
  layout: ScsLayoutBlockV1,
  restoredIds: Set<string>,
): void {
  const pairEdgeKeyById = new Map<string, string>();
  const edgeOccCounts = new Map<string, number>();

  const refKeyForEnd = (id: string): string | undefined => {
    const el = doc.elements.get(id);
    if (el === undefined) return undefined;
    if (el.kind === 'node') return nodeKeyById.get(el.id);
    if (el.kind === 'contour') return contourKeyById.get(el.id);
    if (el.kind === 'pair') {
      const pk = pairEdgeKeyById.get(el.id);
      return pk !== undefined ? `pair:${pk}` : undefined;
    }
    return undefined;
  };

  const remainingPairs = [...pairs.primaryPairs];
  let pairProgress = true;
  while (remainingPairs.length > 0 && pairProgress) {
    pairProgress = false;
    for (let i = 0; i < remainingPairs.length;) {
      const pair = remainingPairs[i]!;
      const srcKey = refKeyForEnd(pair.beginId);
      const dstKey = refKeyForEnd(pair.endId);
      if (srcKey === undefined || dstKey === undefined) {
        i++;
        continue;
      }
      const scopeKey = scopeKeyOf(pair.parentId);
      const attrKeys = (pairs.attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => nodeKeyById.get(a.beginId) ?? '')
        .sort();
      const baseSig = `${scopeKey}|${srcKey}|${dstKey}|0x${pair.scType.toString(16)}|${attrKeys.join(',')}`;
      const occ = (edgeOccCounts.get(baseSig) ?? 0) + 1;
      edgeOccCounts.set(baseSig, occ);
      const edgeKey = buildEdgeSemanticKey(scopeKey, srcKey, dstKey, pair.scType, attrKeys, occ);
      pairEdgeKeyById.set(pair.id, edgeKey);

      const entry = layout.edges?.[edgeKey];
      if (entry !== undefined) {
        applyEdgeLayoutEntry(pair, srcKey, dstKey, entry, nodeVariantsByKey, createdBuses, restoredIds);
      } else if (restoredIds.has(pair.beginId) && restoredIds.has(pair.endId)) {
        restoredIds.add(pair.id);
      }

      remainingPairs.splice(i, 1);
      pairProgress = true;
    }
  }

  const attrOccCounts = new Map<string, number>();
  for (const arc of pairs.attrArcs) {
    const targetEdgeKey = pairEdgeKeyById.get(arc.endId);
    const attrNodeKey = nodeKeyById.get(arc.beginId);
    if (targetEdgeKey === undefined || attrNodeKey === undefined) continue;
    const baseSig = `${targetEdgeKey}|${attrNodeKey}`;
    const occ = (attrOccCounts.get(baseSig) ?? 0) + 1;
    attrOccCounts.set(baseSig, occ);
    const attrKey = buildAttrEdgeKey(targetEdgeKey, attrNodeKey, occ);
    const entry = layout.edges?.[attrKey];
    if (entry !== undefined) {
      applyEdgeLayoutEntry(arc, attrNodeKey, '', entry, nodeVariantsByKey, createdBuses, restoredIds);
    } else if (restoredIds.has(arc.beginId) && restoredIds.has(arc.endId)) {
      restoredIds.add(arc.id);
    }
  }
}

/** Restores saved positions, bends, buses, visual aliases, and contours from `@ostis-studio-layout:v1`, returning the restored element IDs. */
export function applyScsLayout(doc: ScgDocument, layout: ScsLayoutBlockV1): Set<string> {
  const restoredIds = new Set<string>();
  const contourKeyById = computeContourKeys(doc);
  const scopeKeyOf = (parentId: string): string => (parentId === NO_PARENT ? '' : (contourKeyById.get(parentId) ?? ''));

  restoreContourPolygons(doc, contourKeyById, layout, restoredIds);

  const pairs = partitionPairsAndAttrs(doc);
  const allNodes: ScgNode[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind === 'node') allNodes.push(el);
  }
  const nodeKeyById = assignNodeLayoutKeys(doc, allNodes, pairs, contourKeyById, scopeKeyOf, layout);
  const nodeVariantsByKey = restoreNodesAndAliases(doc, allNodes, nodeKeyById, layout, restoredIds);
  const createdBuses = restoreBuses(doc, nodeVariantsByKey, layout, restoredIds);

  restoreEdgesAndAttrArcs(
    doc,
    pairs,
    nodeKeyById,
    contourKeyById,
    nodeVariantsByKey,
    createdBuses,
    scopeKeyOf,
    layout,
    restoredIds,
  );

  return restoredIds;
}
