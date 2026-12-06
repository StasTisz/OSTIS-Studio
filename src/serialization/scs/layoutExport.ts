/*
 * Extracts `@ostis-studio-layout:v1` geometry from an `ScgDocument` using deterministic,
 * editor-UUID-independent semantic keys (scoped system identifiers, content hashes for
 * sc-links, member hashes for `{ ... }` sets, incident signatures for `...` helpers,
 * multi-clone aliases, buses, contour polygons, and edge bends/dot-balances).
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument, ScgNode, ScgPair } from '../../core/model.ts';
import { ScType, isMembershipArcScType } from '../../core/types.ts';
import type { HumanizedScsPlan, InlineTarget } from './humanize.ts';
import {
  allocUniqueKey,
  buildAnonLocalKey,
  buildAttrEdgeKey,
  buildEdgeSemanticKey,
  buildLinkLocalKey,
  buildScopedKey,
  buildSetLocalKey,
  roundCoord,
  roundPoint,
  type LayoutBusEntry,
  type LayoutContourEntry,
  type LayoutEdgeEntry,
  type LayoutNodeEntry,
  type LayoutPoint,
  type ScsLayoutBlockV1,
} from './layoutSchema.ts';
import type { ResolvedScsDocument } from './resolve.ts';

interface NodePlacement {
  readonly key: string;
  readonly aliasIndex: number;
}

function collectInlinedKinds(humanized: HumanizedScsPlan): {
  unnamedHelperIds: Set<string>;
  inlinedSetIds: Set<string>;
} {
  const unnamedHelperIds = new Set<string>();
  const linkOrHelperIds = new Set<string>();

  const walk = (inline: InlineTarget | undefined): void => {
    if (inline === undefined) return;
    if (inline.kind === 'link') {
      linkOrHelperIds.add(inline.nodeId);
    } else if (inline.kind === 'helper') {
      linkOrHelperIds.add(inline.nodeId);
      if (!inline.named) unnamedHelperIds.add(inline.nodeId);
      for (const p of inline.predicates) walk(p.inlineTarget);
    } else {
      for (const m of inline.members) walk(m.inlineTarget);
    }
  };

  for (const edge of humanized.edgesByPairId.values()) walk(edge.inlineTarget);
  const inlinedSetIds = new Set<string>();
  for (const id of humanized.inlinedNodeIds) {
    if (!linkOrHelperIds.has(id)) inlinedSetIds.add(id);
  }
  return { unnamedHelperIds, inlinedSetIds };
}

function buildContourKeys(
  doc: ScgDocument,
  resolved: ResolvedScsDocument,
): { contourKeyById: Map<string, string>; contours: Record<string, LayoutContourEntry> } {
  const rawScsId = new Map<string, string>();
  for (const [id, c] of resolved.contours) rawScsId.set(id, c.scsId);

  const contourKeyById = new Map<string, string>();
  const resolveKey = (id: string): string => {
    const cached = contourKeyById.get(id);
    if (cached !== undefined) return cached;
    const c = resolved.contours.get(id);
    if (c === undefined) return '';
    const parentKey = c.scopeId !== NO_PARENT && resolved.contours.has(c.scopeId) ? resolveKey(c.scopeId) : '';
    const key = parentKey.length > 0 ? `${parentKey}/${c.scsId}` : c.scsId;
    contourKeyById.set(id, key);
    return key;
  };

  const contours: Record<string, LayoutContourEntry> = {};
  for (const el of doc.elements.values()) {
    if (el.kind !== 'contour' || !resolved.contours.has(el.id)) continue;
    const key = resolveKey(el.id);
    if (key.length > 0 && el.points.length >= 3) {
      contours[key] = { points: el.points.map(roundPoint) };
    }
  }
  return { contourKeyById, contours };
}

function isAttrArcToPair(doc: ScgDocument, pair: ScgPair, busOwner: ReadonlyMap<string, string>): boolean {
  if (!doc.elements.has(pair.endId) || doc.elements.get(pair.endId)?.kind !== 'pair') return false;
  if (!isMembershipArcScType(pair.scType)) return false;
  const beginId = busOwner.get(pair.beginId) ?? pair.beginId;
  return doc.elements.get(beginId)?.kind === 'node';
}

export function buildScsLayoutBlock(
  doc: ScgDocument,
  resolved: ResolvedScsDocument,
  humanized: HumanizedScsPlan,
  options?: { readonly foldMainIdtf?: boolean },
): ScsLayoutBlockV1 {
  const { contourKeyById, contours } = buildContourKeys(doc, resolved);
  const { unnamedHelperIds, inlinedSetIds } = collectInlinedKinds(humanized);

  const busOwner = new Map<string, string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') busOwner.set(el.id, el.ownerId);
  }
  const resolveEndTarget = (id: string): string => busOwner.get(id) ?? id;

  const scopeKeyForElement = (elId: string): string => {
    const scopeId = resolved.scopeOfElement.get(elId) ?? NO_PARENT;
    return scopeId === NO_PARENT ? '' : (contourKeyById.get(scopeId) ?? '');
  };

  // Pre-index primary pairs for set member keys and anonymous helper signatures.
  const primaryPairs: ScgPair[] = [];
  const attrArcs: ScgPair[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    if (isAttrArcToPair(doc, el, busOwner)) attrArcs.push(el);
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

  const canonIdOfNode = (id: string): string => resolved.canonicalNodeMap.get(id) ?? id;

  // Assign deterministic base semantic keys to canonical nodes (fixed/links first, then sets, then anon helpers).
  const canonKeyById = new Map<string, string>();
  const keyCounts = new Map<string, number>();

  for (const [id, rNode] of resolved.nodes) {
    if (unnamedHelperIds.has(id) || inlinedSetIds.has(id)) continue;
    const scopeKey = scopeKeyForElement(id);
    let localKey: string;
    if (rNode.isLink && !rNode.hasExplicitSystemIdtf) {
      const isUrl = rNode.element.content.kind === 'url';
      const isConst = isUrl || rNode.constancy === 'const';
      localKey = buildLinkLocalKey(isUrl, isConst, rNode.element.content.data);
    } else {
      localKey = rNode.scsId;
    }
    canonKeyById.set(id, allocUniqueKey(keyCounts, buildScopedKey(scopeKey, localKey)));
  }

  const keyForEndpoint = (id: string): string | undefined => {
    const tId = resolveEndTarget(id);
    const el = doc.elements.get(tId);
    if (el?.kind === 'contour') return contourKeyById.get(el.id);
    if (el?.kind === 'node') return canonKeyById.get(canonIdOfNode(el.id));
    return undefined;
  };

  const resolveSetKey = (nodeId: string): string | undefined => {
    const scopeKey = scopeKeyForElement(nodeId);
    const tokens: string[] = [];
    for (const pair of primaryPairs) {
      if (canonIdOfNode(resolveEndTarget(pair.beginId)) !== nodeId) continue;
      if (pair.scType !== ScType.ConstPermPosArc.value) continue;
      const targetKey = keyForEndpoint(pair.endId);
      if (targetKey === undefined) return undefined;
      const attrNames = (attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => canonKeyById.get(canonIdOfNode(resolveEndTarget(a.beginId))) ?? '')
        .sort();
      tokens.push(`${attrNames.join(',')}:${targetKey}`);
    }
    tokens.sort();
    return buildScopedKey(scopeKey, buildSetLocalKey(tokens));
  };

  // Multi-pass so nested sets resolve bottom-up.
  const remainingSets = new Set(inlinedSetIds);
  let setProgress = true;
  while (remainingSets.size > 0 && setProgress) {
    setProgress = false;
    for (const id of [...remainingSets]) {
      const base = resolveSetKey(id);
      if (base === undefined) continue;
      canonKeyById.set(id, allocUniqueKey(keyCounts, base));
      remainingSets.delete(id);
      setProgress = true;
    }
  }
  for (const id of remainingSets) {
    const rNode = resolved.nodes.get(id);
    const scopeKey = scopeKeyForElement(id);
    canonKeyById.set(id, allocUniqueKey(keyCounts, buildScopedKey(scopeKey, rNode?.scsId ?? id)));
  }

  for (const id of unnamedHelperIds) {
    const rNode = resolved.nodes.get(id);
    if (rNode === undefined) continue;
    const scopeKey = scopeKeyForElement(id);
    const tokens: string[] = [];
    for (const pair of primaryPairs) {
      const bCanon = canonIdOfNode(resolveEndTarget(pair.beginId));
      const eCanon = canonIdOfNode(resolveEndTarget(pair.endId));
      const attrNames = (attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => canonKeyById.get(canonIdOfNode(resolveEndTarget(a.beginId))) ?? '')
        .sort()
        .join(',');
      if (bCanon === id && eCanon !== id) {
        const endTok = keyForEndpoint(pair.endId) ?? (unnamedHelperIds.has(eCanon) ? 'anon' : 'ref');
        tokens.push(`out:0x${pair.scType.toString(16)}:${attrNames}:${endTok}`);
      } else if (eCanon === id && bCanon !== id) {
        const begTok = keyForEndpoint(pair.beginId) ?? (unnamedHelperIds.has(bCanon) ? 'anon' : 'ref');
        tokens.push(`in:0x${pair.scType.toString(16)}:${attrNames}:${begTok}`);
      }
    }
    tokens.sort();
    canonKeyById.set(
      id,
      allocUniqueKey(keyCounts, buildScopedKey(scopeKey, buildAnonLocalKey(rNode.element.scType, tokens))),
    );
  }

  // Group all visible ScgNodes (canonical + clones) by their semantic key in document order.
  const nodesBySemKey = new Map<string, ScgNode[]>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'node') continue;
    const cId = canonIdOfNode(el.id);
    const semKey = canonKeyById.get(cId);
    if (semKey === undefined) continue;
    let list = nodesBySemKey.get(semKey);
    if (list === undefined) {
      list = [];
      nodesBySemKey.set(semKey, list);
    }
    list.push(el);
  }

  const nodePlacementById = new Map<string, NodePlacement>();
  const nodes: Record<string, LayoutNodeEntry> = {};
  for (const [semKey, group] of nodesBySemKey) {
    const primary = group[0]!;
    const aliases: LayoutPoint[] = [];
    for (let i = 0; i < group.length; i++) {
      const node = group[i]!;
      nodePlacementById.set(node.id, { key: semKey, aliasIndex: i });
      if (i > 0) aliases.push(roundPoint(node.pos));
    }
    nodes[semKey] = {
      x: roundCoord(primary.pos.x),
      y: roundCoord(primary.pos.y),
      ...(aliases.length > 0 ? { aliases } : {}),
    };
  }

  const buses: LayoutBusEntry[] = [];
  const busIndexById = new Map<string, number>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'bus' || el.points.length < 2) continue;
    const placement = nodePlacementById.get(el.ownerId);
    if (placement === undefined) continue;
    busIndexById.set(el.id, buses.length);
    buses.push({
      owner: placement.key,
      ...(placement.aliasIndex > 0 ? { aliasIndex: placement.aliasIndex } : {}),
      points: el.points.map(roundPoint),
    });
  }

  const edges: Record<string, LayoutEdgeEntry> = {};
  const pairEdgeKeyById = new Map<string, string>();
  const edgeOccCounts = new Map<string, number>();

  const refKeyForEnd = (rawId: string): string | undefined => {
    const targetId = resolveEndTarget(rawId);
    const el = doc.elements.get(targetId);
    if (el === undefined) return undefined;
    if (el.kind === 'node') return nodePlacementById.get(el.id)?.key;
    if (el.kind === 'contour') return contourKeyById.get(el.id);
    if (el.kind === 'pair') {
      const pk = pairEdgeKeyById.get(el.id);
      return pk !== undefined ? `pair:${pk}` : undefined;
    }
    return undefined;
  };

  // Multi-pass over primary pairs (dependencies before pair-on-pair references).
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
      const scopeKey = scopeKeyForElement(pair.id);
      const attrKeys = (attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => nodePlacementById.get(resolveEndTarget(a.beginId))?.key ?? '')
        .sort();
      const baseSig = `${scopeKey}|${srcKey}|${dstKey}|0x${pair.scType.toString(16)}|${attrKeys.join(',')}`;
      const occ = (edgeOccCounts.get(baseSig) ?? 0) + 1;
      edgeOccCounts.set(baseSig, occ);
      const edgeKey = buildEdgeSemanticKey(scopeKey, srcKey, dstKey, pair.scType, attrKeys, occ);
      pairEdgeKeyById.set(pair.id, edgeKey);

      const bBus = busIndexById.get(pair.beginId);
      const eBus = busIndexById.get(pair.endId);
      const bAlias = bBus === undefined ? nodePlacementById.get(pair.beginId)?.aliasIndex : undefined;
      const eAlias = eBus === undefined ? nodePlacementById.get(pair.endId)?.aliasIndex : undefined;
      const beginDot = roundCoord(pair.beginDot);
      const endDot = roundCoord(pair.endDot);
      const entry: LayoutEdgeEntry = {
        ...(pair.points.length > 0 ? { points: pair.points.map(roundPoint) } : {}),
        ...(beginDot !== 0 ? { beginDot } : {}),
        ...(endDot !== 0 ? { endDot } : {}),
        ...(bAlias !== undefined && bAlias > 0 ? { beginAlias: bAlias } : {}),
        ...(eAlias !== undefined && eAlias > 0 ? { endAlias: eAlias } : {}),
        ...(bBus !== undefined ? { beginBus: bBus } : {}),
        ...(eBus !== undefined ? { endBus: eBus } : {}),
      };
      if (Object.keys(entry).length > 0) edges[edgeKey] = entry;

      remainingPairs.splice(i, 1);
      pairProgress = true;
    }
  }

  const attrOccCounts = new Map<string, number>();
  for (const arc of attrArcs) {
    const targetEdgeKey = pairEdgeKeyById.get(arc.endId);
    const attrNodeId = resolveEndTarget(arc.beginId);
    const attrPlace = nodePlacementById.get(attrNodeId);
    if (targetEdgeKey === undefined || attrPlace === undefined) continue;
    const baseSig = `${targetEdgeKey}|${attrPlace.key}`;
    const occ = (attrOccCounts.get(baseSig) ?? 0) + 1;
    attrOccCounts.set(baseSig, occ);
    const attrKey = buildAttrEdgeKey(targetEdgeKey, attrPlace.key, occ);

    const bBus = busIndexById.get(arc.beginId);
    const bAlias = bBus === undefined ? attrPlace.aliasIndex : undefined;
    const beginDot = roundCoord(arc.beginDot);
    const endDot = roundCoord(arc.endDot);
    const defaultAttrDot = endDot === 0.5 && arc.points.length === 0 && beginDot === 0 && !bAlias && bBus === undefined;
    if (!defaultAttrDot) {
      const entry: LayoutEdgeEntry = {
        ...(arc.points.length > 0 ? { points: arc.points.map(roundPoint) } : {}),
        ...(beginDot !== 0 ? { beginDot } : {}),
        ...(endDot !== 0 ? { endDot } : {}),
        ...(bAlias !== undefined && bAlias > 0 ? { beginAlias: bAlias } : {}),
        ...(bBus !== undefined ? { beginBus: bBus } : {}),
      };
      if (Object.keys(entry).length > 0) edges[attrKey] = entry;
    }
  }

  return {
    version: 1,
    ...(options?.foldMainIdtf !== undefined ? { foldMainIdtf: options.foldMainIdtf } : {}),
    nodes,
    ...(buses.length > 0 ? { buses } : {}),
    ...(Object.keys(edges).length > 0 ? { edges } : {}),
    ...(Object.keys(contours).length > 0 ? { contours } : {}),
  };
}
