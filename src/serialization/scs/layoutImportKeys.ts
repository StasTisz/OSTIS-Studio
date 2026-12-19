/*
 * Semantic key assignment helpers for `@ostis-studio-layout:v1` import: computes contour
 * path keys, partitions primary vs attribute pairs, and deterministically matches named,
 * link, `{ ... }` tuple-set, and anonymous helper nodes to layout entries.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgContour, ScgDocument, ScgNode, ScgPair } from '../../core/model.ts';
import { ScType, isMembershipArcScType } from '../../core/types.ts';
import {
  allocUniqueKey,
  buildAnonLocalKey,
  buildLinkLocalKey,
  buildScopedKey,
  buildSetLocalKey,
  type ScsLayoutBlockV1,
} from './layoutSchema.ts';

/** Document pairs split into primary edges vs attribute arcs attached to those edges. */
export interface PartitionedPairs {
  readonly primaryPairs: ScgPair[];
  readonly attrArcs: ScgPair[];
  readonly attrsOfPrimaryPair: Map<string, ScgPair[]>;
}

function isImportedAttrArc(doc: ScgDocument, pair: ScgPair, referencedPairIds: ReadonlySet<string>): boolean {
  if (referencedPairIds.has(pair.id)) return false;
  if (!isMembershipArcScType(pair.scType)) return false;
  const endEl = doc.elements.get(pair.endId);
  const beginEl = doc.elements.get(pair.beginId);
  return endEl?.kind === 'pair' && beginEl?.kind === 'node';
}

/** Computes deterministic hierarchical slash-separated keys for all contours in `doc`. */
export function computeContourKeys(doc: ScgDocument): Map<string, string> {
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
  const visiting = new Set<string>();
  const resolveKey = (id: string): string => {
    const cached = keyById.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return '';
    const c = contoursById.get(id);
    if (c === undefined) return '';
    visiting.add(id);
    const parentKey = c.parentId !== NO_PARENT && contoursById.has(c.parentId) ? resolveKey(c.parentId) : '';
    visiting.delete(id);
    const name = localNames.get(id) ?? '';
    const key = parentKey.length > 0 ? `${parentKey}/${name}` : name;
    keyById.set(id, key);
    return key;
  };

  for (const id of contoursById.keys()) resolveKey(id);
  return keyById;
}

/** Separates primary edges from attribute membership arcs targeting other pairs. */
export function partitionPairsAndAttrs(doc: ScgDocument): PartitionedPairs {
  const referencedPairIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    if (doc.elements.get(el.beginId)?.kind === 'pair') referencedPairIds.add(el.beginId);
    if (doc.elements.get(el.endId)?.kind === 'pair') referencedPairIds.add(el.endId);
  }
  const primaryPairs: ScgPair[] = [];
  const attrArcs: ScgPair[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    if (isImportedAttrArc(doc, el, referencedPairIds)) attrArcs.push(el);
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
  return { primaryPairs, attrArcs, attrsOfPrimaryPair };
}

function assignTupleSetKeys(
  setNodes: readonly ScgNode[],
  pairs: PartitionedPairs,
  outgoingByNode: ReadonlyMap<string, readonly ScgPair[]>,
  scopeKeyOf: (parentId: string) => string,
  keyForEndpoint: (id: string) => string | undefined,
  nodeKeyById: Map<string, string>,
  keyCounts: Map<string, number>,
  layout: ScsLayoutBlockV1,
): void {
  const remainingSets = new Set(setNodes);
  let setProgress = true;
  while (remainingSets.size > 0 && setProgress) {
    setProgress = false;
    for (const node of [...remainingSets]) {
      const scopeKey = scopeKeyOf(node.parentId);
      const tokens: string[] = [];
      let ready = true;
      for (const pair of outgoingByNode.get(node.id) ?? []) {
        if (pair.scType !== ScType.ConstPermPosArc.value) continue;
        const tKey = keyForEndpoint(pair.endId);
        if (tKey === undefined) {
          ready = false;
          break;
        }
        const attrNames = (pairs.attrsOfPrimaryPair.get(pair.id) ?? [])
          .map((a) => nodeKeyById.get(a.beginId) ?? '')
          .sort();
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
}

function assignAnonymousNodeKeys(
  anonNodes: readonly ScgNode[],
  pairs: PartitionedPairs,
  outgoingByNode: ReadonlyMap<string, readonly ScgPair[]>,
  incomingByNode: ReadonlyMap<string, readonly ScgPair[]>,
  scopeKeyOf: (parentId: string) => string,
  keyForEndpoint: (id: string) => string | undefined,
  nodeKeyById: Map<string, string>,
  keyCounts: Map<string, number>,
): void {
  const anonSet = new Set(anonNodes.map((n) => n.id));
  for (const node of anonNodes) {
    const scopeKey = scopeKeyOf(node.parentId);
    const tokens: string[] = [];
    for (const pair of outgoingByNode.get(node.id) ?? []) {
      if (pair.endId === node.id) continue;
      const attrNames = (pairs.attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => nodeKeyById.get(a.beginId) ?? '')
        .sort()
        .join(',');
      const endTok = anonSet.has(pair.endId) ? 'anon' : (keyForEndpoint(pair.endId) ?? 'ref');
      tokens.push(`out:0x${pair.scType.toString(16)}:${attrNames}:${endTok}`);
    }
    for (const pair of incomingByNode.get(node.id) ?? []) {
      if (pair.beginId === node.id) continue;
      const attrNames = (pairs.attrsOfPrimaryPair.get(pair.id) ?? [])
        .map((a) => nodeKeyById.get(a.beginId) ?? '')
        .sort()
        .join(',');
      const begTok = anonSet.has(pair.beginId) ? 'anon' : (keyForEndpoint(pair.beginId) ?? 'ref');
      tokens.push(`in:0x${pair.scType.toString(16)}:${attrNames}:${begTok}`);
    }
    tokens.sort();
    nodeKeyById.set(
      node.id,
      allocUniqueKey(keyCounts, buildScopedKey(scopeKey, buildAnonLocalKey(node.scType, tokens))),
    );
  }
}

/** Assigns semantic keys matching `layoutExport.ts` for named, link, tuple-set, and anonymous nodes. */
export function assignNodeLayoutKeys(
  doc: ScgDocument,
  allNodes: readonly ScgNode[],
  pairs: PartitionedPairs,
  contourKeyById: ReadonlyMap<string, string>,
  scopeKeyOf: (parentId: string) => string,
  layout: ScsLayoutBlockV1,
): Map<string, string> {
  const setNodes: ScgNode[] = [];
  const anonNodes: ScgNode[] = [];
  const nodeKeyById = new Map<string, string>();
  const keyCounts = new Map<string, number>();

  for (const node of allNodes) {
    const scopeKey = scopeKeyOf(node.parentId);
    if (node.content.kind !== 'empty') {
      const sysCandidate =
        node.systemIdtf !== '' && node.systemIdtf !== node.content.data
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

  if (setNodes.length === 0 && anonNodes.length === 0) return nodeKeyById;

  const outgoingByNode = new Map<string, ScgPair[]>();
  const incomingByNode = new Map<string, ScgPair[]>();
  for (const pair of pairs.primaryPairs) {
    let outList = outgoingByNode.get(pair.beginId);
    if (outList === undefined) {
      outList = [];
      outgoingByNode.set(pair.beginId, outList);
    }
    outList.push(pair);
    let inList = incomingByNode.get(pair.endId);
    if (inList === undefined) {
      inList = [];
      incomingByNode.set(pair.endId, inList);
    }
    inList.push(pair);
  }

  const keyForEndpoint = (id: string): string | undefined => {
    const el = doc.elements.get(id);
    if (el?.kind === 'contour') return contourKeyById.get(el.id);
    if (el?.kind === 'node') return nodeKeyById.get(el.id);
    return undefined;
  };

  assignTupleSetKeys(setNodes, pairs, outgoingByNode, scopeKeyOf, keyForEndpoint, nodeKeyById, keyCounts, layout);
  assignAnonymousNodeKeys(
    anonNodes,
    pairs,
    outgoingByNode,
    incomingByNode,
    scopeKeyOf,
    keyForEndpoint,
    nodeKeyById,
    keyCounts,
  );
  return nodeKeyById;
}
