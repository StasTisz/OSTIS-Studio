/*
 * Smart semantic `visualAliasOfId` splitting for SCs -> SCg import (100% lossless in `writeScs()`):
 * - Rule 1A: separates named classifier/relation definition hubs from bare `C -> instance` typing arcs.
 * - Rule 1B: splits pure class-membership tags spanning >= 2 relational depth layers.
 * - Rule 2: clones high-fan-in domain target classes (`nrel_first_domain` / `nrel_second_domain` /
 *   `nrel_definitional_domain` + `nrel_combination` sets) per coupled relation cluster.
 */

import { createNode } from '../../core/document.ts';
import {
  copyInferredScType,
  getEffectiveScType,
  type ScgDocument,
  type ScgNode,
  type ScgPair,
} from '../../core/model.ts';
import { ScType, isMembershipArcScType } from '../../core/types.ts';

const DOMAIN_ATTR_NAMES = new Set(['nrel_first_domain', 'nrel_second_domain', 'nrel_definitional_domain']);

interface IndexedScopes {
  readonly pairAttrNames: Map<string, Set<string>>;
  readonly pairMetaTargets: Set<string>;
  readonly primaryByScope: Map<string, ScgPair[]>;
  readonly nodesByScope: Map<string, ScgNode[]>;
}

interface ScopeClassifierAnalysis {
  readonly structuralCount: Map<string, number>;
  readonly typingArcsByNode: Map<string, ScgPair[]>;
  readonly relDepth: Map<string, number>;
  readonly relDeg: Map<string, number>;
}

function addMapList<T>(map: Map<string, T[]>, key: string, value: T): void {
  let list = map.get(key);
  if (list === undefined) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}

/** True for named class/relation nodes (excludes anonymous/local `..` tuples and plain instances). */
export function isClassifierNode(node: ScgNode): boolean {
  if (node.systemIdtf === '' || node.systemIdtf.startsWith('..')) return false;
  const t = ScType.from(getEffectiveScType(node));
  return t.isClass() || t.isNonRole() || t.isRole() || t.isSuperclass();
}

function createVisualAlias(doc: ScgDocument, canonical: ScgNode): ScgNode {
  return createNode(doc, {
    scType: canonical.scType,
    ...copyInferredScType(canonical),
    visualAliasOfId: canonical.id,
    systemIdtf: canonical.systemIdtf,
    parentId: canonical.parentId,
  });
}

function computeRelationalDepths(
  nodeIds: readonly string[],
  relEdges: readonly { readonly from: string; readonly to: string }[],
): { readonly depth: Map<string, number>; readonly deg: Map<string, number> } {
  const outAdj = new Map<string, string[]>();
  const deg = new Map<string, number>();
  for (const id of nodeIds) {
    outAdj.set(id, []);
    deg.set(id, 0);
  }
  for (const e of relEdges) {
    if (e.from === e.to) continue;
    outAdj.get(e.from)?.push(e.to);
    deg.set(e.from, (deg.get(e.from) ?? 0) + 1);
    deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
  }

  const state = new Map<string, 'unvisited' | 'active' | 'done'>();
  const dagOut = new Map<string, string[]>();
  const dagIn = new Map<string, number>();
  for (const id of nodeIds) {
    state.set(id, 'unvisited');
    dagOut.set(id, []);
    dagIn.set(id, 0);
  }
  const stack: { readonly u: string; idx: number }[] = [];
  for (const startId of nodeIds) {
    if (state.get(startId) !== 'unvisited') continue;
    state.set(startId, 'active');
    stack.push({ u: startId, idx: 0 });
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const neighbors = outAdj.get(frame.u) ?? [];
      if (frame.idx >= neighbors.length) {
        state.set(frame.u, 'done');
        stack.pop();
        continue;
      }
      const v = neighbors[frame.idx++]!;
      const st = state.get(v);
      if (st === 'active') continue;
      dagOut.get(frame.u)?.push(v);
      dagIn.set(v, (dagIn.get(v) ?? 0) + 1);
      if (st === 'unvisited') {
        state.set(v, 'active');
        stack.push({ u: v, idx: 0 });
      }
    }
  }

  const depth = new Map<string, number>();
  const q: string[] = [];
  for (const id of nodeIds) {
    depth.set(id, 0);
    if ((dagIn.get(id) ?? 0) === 0) q.push(id);
  }
  for (let qi = 0; qi < q.length; qi++) {
    const u = q[qi]!;
    const ud = depth.get(u) ?? 0;
    for (const v of dagOut.get(u) ?? []) {
      if ((depth.get(v) ?? 0) < ud + 1) depth.set(v, ud + 1);
      const next = (dagIn.get(v) ?? 0) - 1;
      dagIn.set(v, next);
      if (next === 0) q.push(v);
    }
  }
  return { depth, deg };
}

function indexDocumentScopes(doc: ScgDocument): IndexedScopes {
  const pairAttrNames = new Map<string, Set<string>>();
  const pairMetaTargets = new Set<string>();
  const primaryByScope = new Map<string, ScgPair[]>();
  const nodesByScope = new Map<string, ScgNode[]>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      addMapList(nodesByScope, el.parentId, el);
    } else if (el.kind === 'pair') {
      const endEl = doc.elements.get(el.endId);
      const beginEl = doc.elements.get(el.beginId);
      if (endEl?.kind === 'pair') {
        if (beginEl?.kind === 'node' && isMembershipArcScType(el.scType) && beginEl.systemIdtf !== '') {
          let set = pairAttrNames.get(endEl.id);
          if (set === undefined) {
            set = new Set();
            pairAttrNames.set(endEl.id, set);
          }
          set.add(beginEl.systemIdtf);
        } else {
          pairMetaTargets.add(endEl.id);
        }
      } else if (
        beginEl?.kind === 'node' &&
        endEl?.kind === 'node' &&
        beginEl.parentId === el.parentId &&
        endEl.parentId === el.parentId &&
        beginEl.id !== endEl.id
      ) {
        addMapList(primaryByScope, el.parentId, el);
      }
    }
  }

  return { pairAttrNames, pairMetaTargets, primaryByScope, nodesByScope };
}

function analyzeScopeClassifiers(
  doc: ScgDocument,
  scopeNodes: readonly ScgNode[],
  pairs: readonly ScgPair[],
  incident: ReadonlyMap<string, readonly ScgPair[]>,
  pairAttrNames: ReadonlyMap<string, ReadonlySet<string>>,
  pairMetaTargets: ReadonlySet<string>,
): ScopeClassifierAnalysis {
  const isBareTypingArc = (p: ScgPair, sourceId: string): boolean => {
    if (p.beginId !== sourceId || !isMembershipArcScType(p.scType)) return false;
    if ((pairAttrNames.get(p.id)?.size ?? 0) > 0 || pairMetaTargets.has(p.id)) return false;
    const target = doc.elements.get(p.endId);
    return target?.kind === 'node' && target.content.kind === 'empty';
  };

  const pureClassifierIds = new Set<string>();
  const structuralCount = new Map<string, number>();
  const typingArcsByNode = new Map<string, ScgPair[]>();

  for (const node of scopeNodes) {
    if (node.content.kind !== 'empty' || node.visualAliasOfId !== undefined || !isClassifierNode(node)) continue;
    const inc = incident.get(node.id) ?? [];
    if (inc.length === 0) continue;
    const typing: ScgPair[] = [];
    let structural = 0;
    for (const p of inc) {
      if (isBareTypingArc(p, node.id)) typing.push(p);
      else structural++;
    }
    structuralCount.set(node.id, structural);
    typingArcsByNode.set(node.id, typing);
    if (structural === 0 && typing.length >= 2) pureClassifierIds.add(node.id);
  }

  const relEdges: { from: string; to: string }[] = [];
  for (const p of pairs) {
    if (pureClassifierIds.has(p.beginId) && isBareTypingArc(p, p.beginId)) continue;
    relEdges.push({ from: p.beginId, to: p.endId });
  }
  const { depth: relDepth, deg: relDeg } = computeRelationalDepths(
    scopeNodes.map((n) => n.id),
    relEdges,
  );
  return { structuralCount, typingArcsByNode, relDepth, relDeg };
}

/** Rules 1A & 1B: split instance-typing arcs from definition hubs and cross-depth pure classifiers. */
function splitClassifierTypingHubs(
  doc: ScgDocument,
  scopeNodes: readonly ScgNode[],
  analysis: ScopeClassifierAnalysis,
): number {
  let created = 0;
  for (const node of scopeNodes) {
    const typing = analysis.typingArcsByNode.get(node.id);
    if (typing === undefined || typing.length === 0) continue;
    const structural = analysis.structuralCount.get(node.id) ?? 0;

    if (structural >= 2) {
      for (const p of typing) {
        const alias = createVisualAlias(doc, node);
        p.beginId = alias.id;
        created++;
      }
    } else if (structural === 0 && typing.length >= 2) {
      let minD = Infinity;
      let maxD = -Infinity;
      let activeCount = 0;
      for (const p of typing) {
        if ((analysis.relDeg.get(p.endId) ?? 0) === 0) continue;
        activeCount++;
        const d = analysis.relDepth.get(p.endId) ?? 0;
        if (d < minD) minD = d;
        if (d > maxD) maxD = d;
      }
      if (activeCount >= 2 && maxD - minD >= 2) {
        for (let i = 1; i < typing.length; i++) {
          const alias = createVisualAlias(doc, node);
          typing[i]!.beginId = alias.id;
          created++;
        }
      }
    }
  }
  return created;
}

/** Rule 2: split high-fan-in domain target classes per coupled relation cluster. */
function splitDomainTargetClusters(
  doc: ScgDocument,
  scopeNodes: readonly ScgNode[],
  pairs: readonly ScgPair[],
  incident: ReadonlyMap<string, readonly ScgPair[]>,
  pairAttrNames: ReadonlyMap<string, ReadonlySet<string>>,
  pairMetaTargets: ReadonlySet<string>,
): number {
  const combinationOwnerBySet = new Map<string, string>();
  for (const p of pairs) {
    if (pairAttrNames.get(p.id)?.has('nrel_combination')) {
      const relPair = pairs.find(
        (q) => q.endId === p.endId && pairAttrNames.get(q.id)?.has('nrel_definitional_domain'),
      );
      if (relPair !== undefined) combinationOwnerBySet.set(p.beginId, relPair.beginId);
    }
  }

  const isDomainPair = (p: ScgPair): boolean => {
    if (pairMetaTargets.has(p.id)) return false;
    const attrs = pairAttrNames.get(p.id);
    if (attrs !== undefined) {
      for (const a of attrs) {
        if (DOMAIN_ATTR_NAMES.has(a)) return true;
      }
    }
    return combinationOwnerBySet.has(p.beginId) && isMembershipArcScType(p.scType);
  };

  const relNeighbors = new Map<string, Set<string>>();
  for (const p of pairs) {
    if (!isDomainPair(p) && pairAttrNames.get(p.id)?.has('nrel_reverse_relation') && p.beginId !== p.endId) {
      (relNeighbors.get(p.beginId) ?? relNeighbors.set(p.beginId, new Set()).get(p.beginId)!).add(p.endId);
      (relNeighbors.get(p.endId) ?? relNeighbors.set(p.endId, new Set()).get(p.endId)!).add(p.beginId);
    }
  }

  const clusterIdOf = (relNodeId: string): string => {
    const visited = new Set<string>([relNodeId]);
    const queue = [relNodeId];
    let minId = relNodeId;
    for (let qi = 0; qi < queue.length; qi++) {
      const cur = queue[qi]!;
      if (cur < minId) minId = cur;
      for (const nb of relNeighbors.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    return minId;
  };

  let created = 0;
  for (const node of scopeNodes) {
    if (node.content.kind !== 'empty' || node.visualAliasOfId !== undefined || !isClassifierNode(node)) continue;
    const inc = incident.get(node.id) ?? [];
    const domainPairs: ScgPair[] = [];
    let nonDomainCount = 0;
    for (const p of inc) {
      if (p.endId === node.id && isDomainPair(p)) domainPairs.push(p);
      else if (p.beginId === node.id || p.endId === node.id) nonDomainCount++;
    }
    if (domainPairs.length < 3) continue;

    const byCluster = new Map<string, ScgPair[]>();
    for (const p of domainPairs) {
      const relSource = combinationOwnerBySet.get(p.beginId) ?? p.beginId;
      addMapList(byCluster, clusterIdOf(relSource), p);
    }
    const clusters = [...byCluster.values()];
    if (clusters.length <= 1 && nonDomainCount === 0) continue;

    for (let i = 0; i < clusters.length; i++) {
      if (nonDomainCount === 0 && i === 0) continue;
      const alias = createVisualAlias(doc, node);
      for (const p of clusters[i]!) p.endId = alias.id;
      created++;
    }
  }
  return created;
}

/** Splits tangled semantic hub nodes into lossless `visualAliasOfId` local copies mirroring GWF style. */
export function splitSemanticHubAliases(doc: ScgDocument): number {
  const { pairAttrNames, pairMetaTargets, primaryByScope, nodesByScope } = indexDocumentScopes(doc);
  let created = 0;

  for (const [scopeId, pairs] of primaryByScope) {
    const scopeNodes = nodesByScope.get(scopeId) ?? [];
    const incident = new Map<string, ScgPair[]>();
    for (const p of pairs) {
      addMapList(incident, p.beginId, p);
      addMapList(incident, p.endId, p);
    }

    const analysis = analyzeScopeClassifiers(doc, scopeNodes, pairs, incident, pairAttrNames, pairMetaTargets);
    created += splitClassifierTypingHubs(doc, scopeNodes, analysis);
    created += splitDomainTargetClusters(doc, scopeNodes, pairs, incident, pairAttrNames, pairMetaTargets);
  }

  return created;
}
