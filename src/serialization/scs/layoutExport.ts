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
  createNullRecord,
  roundCoord,
  roundPoint,
  type LayoutBusEntry,
  type LayoutContourEntry,
  type LayoutEdgeEntry,
  type LayoutNodeEntry,
  type LayoutPoint,
  type ScsLayoutBlockV1,
} from './layoutSchema.ts';
import { isValidScsUrlLiteral } from './mapping.ts';
import type { ResolvedScsDocument } from './resolve.ts';

interface NodePlacement {
  readonly key: string;
  readonly aliasIndex: number;
}

interface ExportContext {
  readonly doc: ScgDocument;
  readonly resolved: ResolvedScsDocument;
  readonly contourKeyById: ReadonlyMap<string, string>;
  readonly busOwner: ReadonlyMap<string, string>;
  readonly primaryPairs: readonly ScgPair[];
  readonly attrArcs: readonly ScgPair[];
  readonly attrsOfPrimaryPair: ReadonlyMap<string, readonly ScgPair[]>;
  resolveEndTarget(id: string): string;
  canonIdOfNode(id: string): string;
  scopeKeyForElement(elId: string): string;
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
  const contourKeyById = new Map<string, string>();
  const visiting = new Set<string>();
  const resolveKey = (id: string): string => {
    const cached = contourKeyById.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return '';
    const c = resolved.contours.get(id);
    if (c === undefined) return '';
    visiting.add(id);
    const parentKey = c.scopeId !== NO_PARENT && resolved.contours.has(c.scopeId) ? resolveKey(c.scopeId) : '';
    visiting.delete(id);
    const key = parentKey.length > 0 ? `${parentKey}/${c.scsId}` : c.scsId;
    contourKeyById.set(id, key);
    return key;
  };

  const contours = createNullRecord<LayoutContourEntry>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'contour' || !resolved.contours.has(el.id)) continue;
    const key = resolveKey(el.id);
    if (key.length > 0 && el.points.length >= 3) {
      contours[key] = { points: el.points.map(roundPoint) };
    }
  }
  return { contourKeyById, contours };
}

function isAttrArcToPair(
  doc: ScgDocument,
  pair: ScgPair,
  busOwner: ReadonlyMap<string, string>,
  referencedPairIds: ReadonlySet<string>,
): boolean {
  if (referencedPairIds.has(pair.id)) return false;
  if (!doc.elements.has(pair.endId) || doc.elements.get(pair.endId)?.kind !== 'pair') return false;
  if (!isMembershipArcScType(pair.scType)) return false;
  const beginId = busOwner.get(pair.beginId) ?? pair.beginId;
  return doc.elements.get(beginId)?.kind === 'node';
}

function createExportContext(
  doc: ScgDocument,
  resolved: ResolvedScsDocument,
  contourKeyById: ReadonlyMap<string, string>,
): ExportContext {
  const busOwner = new Map<string, string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') busOwner.set(el.id, el.ownerId);
  }
  const referencedPairIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const bId = busOwner.get(el.beginId) ?? el.beginId;
    const eId = busOwner.get(el.endId) ?? el.endId;
    if (doc.elements.get(bId)?.kind === 'pair') referencedPairIds.add(bId);
    if (doc.elements.get(eId)?.kind === 'pair') referencedPairIds.add(eId);
  }
  const primaryPairs: ScgPair[] = [];
  const attrArcs: ScgPair[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    if (isAttrArcToPair(doc, el, busOwner, referencedPairIds)) attrArcs.push(el);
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

  return {
    doc,
    resolved,
    contourKeyById,
    busOwner,
    primaryPairs,
    attrArcs,
    attrsOfPrimaryPair,
    resolveEndTarget: (id) => busOwner.get(id) ?? id,
    canonIdOfNode: (id) => resolved.canonicalNodeMap.get(id) ?? id,
    scopeKeyForElement: (elId) => {
      const scopeId = resolved.scopeOfElement.get(elId) ?? NO_PARENT;
      return scopeId === NO_PARENT ? '' : (contourKeyById.get(scopeId) ?? '');
    },
  };
}

/** Assigns deterministic base semantic keys to canonical nodes (fixed/links, then sets, then anon helpers). */
function assignCanonicalExportKeys(
  ctx: ExportContext,
  unnamedHelperIds: ReadonlySet<string>,
  inlinedSetIds: ReadonlySet<string>,
): Map<string, string> {
  const canonKeyById = new Map<string, string>();
  const keyCounts = new Map<string, number>();

  for (const [id, rNode] of ctx.resolved.nodes) {
    if (unnamedHelperIds.has(id) || inlinedSetIds.has(id)) continue;
    const scopeKey = ctx.scopeKeyForElement(id);
    const isExportedUrl = rNode.element.content.kind === 'url' && isValidScsUrlLiteral(rNode.element.content.data);
    const localKey =
      rNode.isLink && rNode.scsId.startsWith('..')
        ? buildLinkLocalKey(isExportedUrl, isExportedUrl || rNode.constancy === 'const', rNode.element.content.data)
        : rNode.scsId;
    canonKeyById.set(id, allocUniqueKey(keyCounts, buildScopedKey(scopeKey, localKey)));
  }

  const keyForEndpoint = (id: string): string | undefined => {
    const el = ctx.doc.elements.get(ctx.resolveEndTarget(id));
    if (el?.kind === 'contour') return ctx.contourKeyById.get(el.id);
    if (el?.kind === 'node') return canonKeyById.get(ctx.canonIdOfNode(el.id));
    return undefined;
  };

  const outgoingByCanon = new Map<string, ScgPair[]>();
  const incomingByCanon = new Map<string, ScgPair[]>();
  if (inlinedSetIds.size > 0 || unnamedHelperIds.size > 0) {
    for (const pair of ctx.primaryPairs) {
      const bCanon = ctx.canonIdOfNode(ctx.resolveEndTarget(pair.beginId));
      const eCanon = ctx.canonIdOfNode(ctx.resolveEndTarget(pair.endId));
      let outList = outgoingByCanon.get(bCanon);
      if (outList === undefined) {
        outList = [];
        outgoingByCanon.set(bCanon, outList);
      }
      outList.push(pair);
      let inList = incomingByCanon.get(eCanon);
      if (inList === undefined) {
        inList = [];
        incomingByCanon.set(eCanon, inList);
      }
      inList.push(pair);
    }
  }

  // Multi-pass so nested sets resolve bottom-up.
  const remainingSets = new Set(inlinedSetIds);
  let setProgress = true;
  while (remainingSets.size > 0 && setProgress) {
    setProgress = false;
    for (const id of [...remainingSets]) {
      const tokens: string[] = [];
      let ready = true;
      for (const pair of outgoingByCanon.get(id) ?? []) {
        if (pair.scType !== ScType.ConstPermPosArc.value) continue;
        const targetKey = keyForEndpoint(pair.endId);
        if (targetKey === undefined) {
          ready = false;
          break;
        }
        const attrNames = (ctx.attrsOfPrimaryPair.get(pair.id) ?? [])
          .map((a) => canonKeyById.get(ctx.canonIdOfNode(ctx.resolveEndTarget(a.beginId))) ?? '')
          .sort();
        tokens.push(`${attrNames.join(',')}:${targetKey}`);
      }
      if (!ready) continue;
      tokens.sort();
      const base = buildScopedKey(ctx.scopeKeyForElement(id), buildSetLocalKey(tokens));
      canonKeyById.set(id, allocUniqueKey(keyCounts, base));
      remainingSets.delete(id);
      setProgress = true;
    }
  }
  for (const id of remainingSets) {
    const rNode = ctx.resolved.nodes.get(id);
    canonKeyById.set(id, allocUniqueKey(keyCounts, buildScopedKey(ctx.scopeKeyForElement(id), rNode?.scsId ?? id)));
  }

  for (const id of unnamedHelperIds) {
    const rNode = ctx.resolved.nodes.get(id);
    if (rNode === undefined) continue;
    const tokens: string[] = [];
    for (const pair of outgoingByCanon.get(id) ?? []) {
      const eCanon = ctx.canonIdOfNode(ctx.resolveEndTarget(pair.endId));
      if (eCanon === id) continue;
      const attrNames = (ctx.attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => canonKeyById.get(ctx.canonIdOfNode(ctx.resolveEndTarget(a.beginId))) ?? '')
        .sort()
        .join(',');
      const endTok = unnamedHelperIds.has(eCanon) ? 'anon' : (keyForEndpoint(pair.endId) ?? 'ref');
      tokens.push(`out:0x${pair.scType.toString(16)}:${attrNames}:${endTok}`);
    }
    for (const pair of incomingByCanon.get(id) ?? []) {
      const bCanon = ctx.canonIdOfNode(ctx.resolveEndTarget(pair.beginId));
      if (bCanon === id) continue;
      const attrNames = (ctx.attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => canonKeyById.get(ctx.canonIdOfNode(ctx.resolveEndTarget(a.beginId))) ?? '')
        .sort()
        .join(',');
      const begTok = unnamedHelperIds.has(bCanon) ? 'anon' : (keyForEndpoint(pair.beginId) ?? 'ref');
      tokens.push(`in:0x${pair.scType.toString(16)}:${attrNames}:${begTok}`);
    }
    tokens.sort();
    canonKeyById.set(
      id,
      allocUniqueKey(
        keyCounts,
        buildScopedKey(ctx.scopeKeyForElement(id), buildAnonLocalKey(rNode.element.scType, tokens)),
      ),
    );
  }
  return canonKeyById;
}

function buildNodeAndBusEntries(
  ctx: ExportContext,
  canonKeyById: ReadonlyMap<string, string>,
): {
  nodes: Record<string, LayoutNodeEntry>;
  nodePlacementById: Map<string, NodePlacement>;
  buses: LayoutBusEntry[];
  busIndexById: Map<string, number>;
} {
  const nodesBySemKey = new Map<string, ScgNode[]>();
  for (const el of ctx.doc.elements.values()) {
    if (el.kind !== 'node') continue;
    const semKey = canonKeyById.get(ctx.canonIdOfNode(el.id));
    if (semKey === undefined) continue;
    let list = nodesBySemKey.get(semKey);
    if (list === undefined) {
      list = [];
      nodesBySemKey.set(semKey, list);
    }
    list.push(el);
  }

  const nodePlacementById = new Map<string, NodePlacement>();
  const nodes = createNullRecord<LayoutNodeEntry>();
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
  for (const el of ctx.doc.elements.values()) {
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

  return { nodes, nodePlacementById, buses, busIndexById };
}

function buildEdgeAndAttrEntries(
  ctx: ExportContext,
  nodePlacementById: ReadonlyMap<string, NodePlacement>,
  busIndexById: ReadonlyMap<string, number>,
): Record<string, LayoutEdgeEntry> {
  const edges = createNullRecord<LayoutEdgeEntry>();
  const pairEdgeKeyById = new Map<string, string>();
  const edgeOccCounts = new Map<string, number>();

  const refKeyForEnd = (rawId: string): string | undefined => {
    const el = ctx.doc.elements.get(ctx.resolveEndTarget(rawId));
    if (el === undefined) return undefined;
    if (el.kind === 'node') return nodePlacementById.get(el.id)?.key;
    if (el.kind === 'contour') return ctx.contourKeyById.get(el.id);
    if (el.kind === 'pair') {
      const pk = pairEdgeKeyById.get(el.id);
      return pk !== undefined ? `pair:${pk}` : undefined;
    }
    return undefined;
  };

  let remainingPairs: readonly ScgPair[] = ctx.primaryPairs;
  let pairProgress = true;
  while (remainingPairs.length > 0 && pairProgress) {
    pairProgress = false;
    const nextRemaining: ScgPair[] = [];
    for (const pair of remainingPairs) {
      const srcKey = refKeyForEnd(pair.beginId);
      const dstKey = refKeyForEnd(pair.endId);
      if (srcKey === undefined || dstKey === undefined) {
        nextRemaining.push(pair);
        continue;
      }
      const scopeKey = ctx.scopeKeyForElement(pair.id);
      const attrKeys = (ctx.attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => nodePlacementById.get(ctx.resolveEndTarget(a.beginId))?.key ?? '')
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
      pairProgress = true;
    }
    remainingPairs = nextRemaining;
  }

  const attrOccCounts = new Map<string, number>();
  for (const arc of ctx.attrArcs) {
    const targetEdgeKey = pairEdgeKeyById.get(arc.endId);
    const attrPlace = nodePlacementById.get(ctx.resolveEndTarget(arc.beginId));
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

  return edges;
}

/** Captures manual positions, bends, buses, contours, and visual aliases into a non-destructive `@ostis-studio-layout:v1` block. */
export function buildScsLayoutBlock(
  doc: ScgDocument,
  resolved: ResolvedScsDocument,
  humanized: HumanizedScsPlan,
  options?: { readonly foldMainIdtf?: boolean },
): ScsLayoutBlockV1 {
  const { contourKeyById, contours } = buildContourKeys(doc, resolved);
  const { unnamedHelperIds, inlinedSetIds } = collectInlinedKinds(humanized);
  const ctx = createExportContext(doc, resolved, contourKeyById);
  const canonKeyById = assignCanonicalExportKeys(ctx, unnamedHelperIds, inlinedSetIds);
  const { nodes, nodePlacementById, buses, busIndexById } = buildNodeAndBusEntries(ctx, canonKeyById);
  const edges = buildEdgeAndAttrEntries(ctx, nodePlacementById, busIndexById);

  return {
    version: 1,
    ...(options?.foldMainIdtf !== undefined ? { foldMainIdtf: options.foldMainIdtf } : {}),
    nodes,
    ...(buses.length > 0 ? { buses } : {}),
    ...(Object.keys(edges).length > 0 ? { edges } : {}),
    ...(Object.keys(contours).length > 0 ? { contours } : {}),
  };
}
