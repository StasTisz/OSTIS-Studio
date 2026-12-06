/*
 * Restores `@ostis-studio-layout:v1` geometry onto a freshly built `ScgDocument`:
 * matches contours, named/link/set/anonymous nodes, spawns saved visual clones and buses,
 * rewires edges to exact clones/buses, restores waypoints and dot-balances, and returns
 * `restoredIds` so incremental auto-layout leaves saved elements untouched.
 */

import { NO_PARENT, createBus, createNode } from '../../core/document.ts';
import type { ScgBus, ScgContour, ScgDocument, ScgNode, ScgPair } from '../../core/model.ts';
import { ScType, isMembershipArcScType } from '../../core/types.ts';
import {
  allocUniqueKey,
  buildAnonLocalKey,
  buildAttrEdgeKey,
  buildEdgeSemanticKey,
  buildLinkLocalKey,
  buildScopedKey,
  buildSetLocalKey,
  type LayoutEdgeEntry,
  type LayoutPoint,
  type ScsLayoutBlockV1,
} from './layoutSchema.ts';

function clonePoints(pts: readonly LayoutPoint[]): { x: number; y: number }[] {
  return pts.map((p) => ({ x: p.x, y: p.y }));
}

function isImportedAttrArc(doc: ScgDocument, pair: ScgPair): boolean {
  if (!isMembershipArcScType(pair.scType)) return false;
  const endEl = doc.elements.get(pair.endId);
  const beginEl = doc.elements.get(pair.beginId);
  return endEl?.kind === 'pair' && beginEl?.kind === 'node';
}

function computeContourKeys(doc: ScgDocument): Map<string, string> {
  const contoursById = new Map<string, ScgContour>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour') contoursById.set(el.id, el);
  }

  let anonIdx = 0;
  const localNames = new Map<string, string>();
  for (const [id, c] of contoursById) {
    localNames.set(id, c.systemIdtf !== '' ? c.systemIdtf : `..contour_${++anonIdx}`);
  }

  const keyById = new Map<string, string>();
  const resolveKey = (id: string): string => {
    const cached = keyById.get(id);
    if (cached !== undefined) return cached;
    const c = contoursById.get(id);
    if (c === undefined) return '';
    const parentKey = c.parentId !== NO_PARENT && contoursById.has(c.parentId) ? resolveKey(c.parentId) : '';
    const name = localNames.get(id) ?? '';
    const key = parentKey.length > 0 ? `${parentKey}/${name}` : name;
    keyById.set(id, key);
    return key;
  };

  for (const id of contoursById.keys()) resolveKey(id);
  return keyById;
}

export function applyScsLayout(doc: ScgDocument, layout: ScsLayoutBlockV1): Set<string> {
  const restoredIds = new Set<string>();
  const contourKeyById = computeContourKeys(doc);

  const scopeKeyOf = (parentId: string): string => (parentId === NO_PARENT ? '' : (contourKeyById.get(parentId) ?? ''));

  // Step 1: Contours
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

  // Classify pairs before mutating nodes/buses.
  const primaryPairs: ScgPair[] = [];
  const attrArcs: ScgPair[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    if (isImportedAttrArc(doc, el)) attrArcs.push(el);
    else primaryPairs.push(el);
  }

  const attrsOfPrimaryPair = new Map<string, ScgPair[]>();
  for (const arc of attrArcs) {
    let list = attrsOfPrimaryPair.get(arc.endId);
    if (list === undefined) {
      list = [];
      attrsOfPrimaryPair.set(arc.endId, list);
    }
    list.push(arc);
  }

  // Step 2: Assign semantic keys to nodes matching `layoutExport.ts`.
  const allNodes: ScgNode[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind === 'node') allNodes.push(el);
  }

  const setNodes: ScgNode[] = [];
  const anonNodes: ScgNode[] = [];
  const nodeKeyById = new Map<string, string>();
  const keyCounts = new Map<string, number>();

  for (const node of allNodes) {
    const scopeKey = scopeKeyOf(node.parentId);
    if (node.content.kind !== 'empty') {
      const sysCandidate =
        node.systemIdtf !== '' && !node.systemIdtf.startsWith('..') && node.systemIdtf !== node.content.data
          ? buildScopedKey(scopeKey, node.systemIdtf)
          : undefined;
      if (sysCandidate !== undefined && Object.hasOwn(layout.nodes, sysCandidate)) {
        nodeKeyById.set(node.id, allocUniqueKey(keyCounts, sysCandidate));
      } else {
        const isUrl = node.content.kind === 'url';
        const isConst = isUrl || ScType.from(node.scType).isConst();
        const linkBase = buildScopedKey(scopeKey, buildLinkLocalKey(isUrl, isConst, node.content.data));
        nodeKeyById.set(node.id, allocUniqueKey(keyCounts, linkBase));
      }
      continue;
    }
    if (node.systemIdtf.startsWith('..set_')) {
      setNodes.push(node);
      continue;
    }
    if (node.systemIdtf === '') {
      anonNodes.push(node);
      continue;
    }
    nodeKeyById.set(node.id, allocUniqueKey(keyCounts, buildScopedKey(scopeKey, node.systemIdtf)));
  }

  const keyForEndpoint = (id: string): string | undefined => {
    const el = doc.elements.get(id);
    if (el?.kind === 'contour') return contourKeyById.get(el.id);
    if (el?.kind === 'node') return nodeKeyById.get(el.id);
    return undefined;
  };

  // Multi-pass resolution for `{ ... }` tuple sets.
  const remainingSets = new Set(setNodes);
  let setProgress = true;
  while (remainingSets.size > 0 && setProgress) {
    setProgress = false;
    for (const node of [...remainingSets]) {
      const scopeKey = scopeKeyOf(node.parentId);
      const tokens: string[] = [];
      let ready = true;
      for (const pair of primaryPairs) {
        if (pair.beginId !== node.id || pair.scType !== ScType.ConstPermPosArc.value) continue;
        const tKey = keyForEndpoint(pair.endId);
        if (tKey === undefined) {
          ready = false;
          break;
        }
        const attrNames = (attrsOfPrimaryPair.get(pair.id) ?? []).map((a) => nodeKeyById.get(a.beginId) ?? '').sort();
        tokens.push(`${attrNames.join(',')}:${tKey}`);
      }
      if (!ready) continue;
      tokens.sort();
      const setCandidate = buildScopedKey(scopeKey, buildSetLocalKey(tokens));
      const baseKey =
        tokens.length > 0 && Object.hasOwn(layout.nodes, setCandidate)
          ? setCandidate
          : buildScopedKey(scopeKey, node.systemIdtf);
      nodeKeyById.set(node.id, allocUniqueKey(keyCounts, baseKey));
      remainingSets.delete(node);
      setProgress = true;
    }
  }
  for (const node of remainingSets) {
    nodeKeyById.set(node.id, allocUniqueKey(keyCounts, buildScopedKey(scopeKeyOf(node.parentId), node.systemIdtf)));
  }

  const anonSet = new Set(anonNodes.map((n) => n.id));
  for (const node of anonNodes) {
    const scopeKey = scopeKeyOf(node.parentId);
    const tokens: string[] = [];
    for (const pair of primaryPairs) {
      const attrNames = (attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => nodeKeyById.get(a.beginId) ?? '')
        .sort()
        .join(',');
      if (pair.beginId === node.id && pair.endId !== node.id) {
        const endTok = keyForEndpoint(pair.endId) ?? (anonSet.has(pair.endId) ? 'anon' : 'ref');
        tokens.push(`out:0x${pair.scType.toString(16)}:${attrNames}:${endTok}`);
      } else if (pair.endId === node.id && pair.beginId !== node.id) {
        const begTok = keyForEndpoint(pair.beginId) ?? (anonSet.has(pair.beginId) ? 'anon' : 'ref');
        tokens.push(`in:0x${pair.scType.toString(16)}:${attrNames}:${begTok}`);
      }
    }
    tokens.sort();
    nodeKeyById.set(
      node.id,
      allocUniqueKey(keyCounts, buildScopedKey(scopeKey, buildAnonLocalKey(node.scType, tokens))),
    );
  }

  // Apply coordinates and spawn saved visual clones (`aliases`).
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
        ...(node.inferredScType !== undefined ? { inferredScType: node.inferredScType } : {}),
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

  // Step 3: Buses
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

  // Step 4: Primary pairs and attribute arcs.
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

  const applyEdgeEntry = (pair: ScgPair, srcKey: string, dstKey: string, entry: LayoutEdgeEntry): void => {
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
  };

  const remainingPairs = [...primaryPairs];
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
      const attrKeys = (attrsOfPrimaryPair.get(pair.id) ?? []).map((a) => nodeKeyById.get(a.beginId) ?? '').sort();
      const baseSig = `${scopeKey}|${srcKey}|${dstKey}|0x${pair.scType.toString(16)}|${attrKeys.join(',')}`;
      const occ = (edgeOccCounts.get(baseSig) ?? 0) + 1;
      edgeOccCounts.set(baseSig, occ);
      const edgeKey = buildEdgeSemanticKey(scopeKey, srcKey, dstKey, pair.scType, attrKeys, occ);
      pairEdgeKeyById.set(pair.id, edgeKey);

      const entry = layout.edges?.[edgeKey];
      if (entry !== undefined) {
        applyEdgeEntry(pair, srcKey, dstKey, entry);
      } else if (restoredIds.has(pair.beginId) && restoredIds.has(pair.endId)) {
        restoredIds.add(pair.id);
      }

      remainingPairs.splice(i, 1);
      pairProgress = true;
    }
  }

  const attrOccCounts = new Map<string, number>();
  for (const arc of attrArcs) {
    const targetEdgeKey = pairEdgeKeyById.get(arc.endId);
    const attrNodeKey = nodeKeyById.get(arc.beginId);
    if (targetEdgeKey === undefined || attrNodeKey === undefined) continue;
    const baseSig = `${targetEdgeKey}|${attrNodeKey}`;
    const occ = (attrOccCounts.get(baseSig) ?? 0) + 1;
    attrOccCounts.set(baseSig, occ);
    const attrKey = buildAttrEdgeKey(targetEdgeKey, attrNodeKey, occ);
    const entry = layout.edges?.[attrKey];
    if (entry !== undefined) {
      applyEdgeEntry(arc, attrNodeKey, '', entry);
    } else if (restoredIds.has(arc.beginId) && restoredIds.has(arc.endId)) {
      restoredIds.add(arc.id);
    }
  }

  return restoredIds;
}
