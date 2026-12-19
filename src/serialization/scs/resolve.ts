/*
 * Resolves an SCg document into the shape the SCs writer needs: scope tree (contours),
 * element names, multilingual `nrel_main_idtf` entries, attribute folding into level-4
 * predicates, bus-to-owner resolution, and a globally consistent order of pairs.
 */

import { NO_PARENT } from '../../core/document.ts';
import { topoSort } from '../../core/graph.ts';
import type { ScgDocument } from '../../core/model.ts';
import { buildCanonicalNodeMap, resolveNodesAndContours, resolveScopes } from './resolveNames.ts';
import { buildPairDeps, resolvePairs } from './resolvePatterns.ts';
import type {
  MutablePair,
  MutableScopePlan,
  ResolvedPair,
  ResolvedScsDocument,
  ScopeContourStageItem,
  ScopePlan,
  ScsResolveOptions,
} from './resolveTypes.ts';
import { collectDrawnMainIdtfs, collectMappedStandardKeynodes } from './standardKeynodes.ts';

export type {
  ResolvedContour,
  ResolvedMainIdtf,
  ResolvedNode,
  ResolvedPair,
  ResolvedPairAttr,
  ResolvedScsDocument,
  ScopePlan,
  ScsResolveOptions,
} from './resolveTypes.ts';

/** Resolves canonical node IDs, contour scopes, level-4 attributes, and topological pair emission plans for SCs export. */
export function resolveDocumentForScs(doc: ScgDocument, options: ScsResolveOptions = {}): ResolvedScsDocument {
  const warnings: string[] = [];

  const mappedKeynodes = options.mapStandardKeynodes ? collectMappedStandardKeynodes(doc) : new Map<string, string>();
  const drawnMainIdtfs = options.mapStandardKeynodes
    ? collectDrawnMainIdtfs(doc, mappedKeynodes)
    : new Map<string, Record<string, string>>();
  const canonicalNodeMap = buildCanonicalNodeMap(doc, mappedKeynodes, drawnMainIdtfs, warnings);
  const { contourIds, scopeOfElement, scopePlans } = resolveScopes(doc, warnings);
  const { nodes, contours } = resolveNodesAndContours(
    doc,
    canonicalNodeMap,
    mappedKeynodes,
    scopeOfElement,
    scopePlans,
    warnings,
  );
  const pairRecords = resolvePairs(doc, nodes, canonicalNodeMap, scopeOfElement, warnings);
  orderPairsAndContours(pairRecords, contourIds, scopeOfElement, scopePlans, warnings);

  const finalPairs = new Map<string, ResolvedPair>();
  for (const [id, record] of pairRecords) {
    finalPairs.set(id, {
      element: record.element,
      ...(record.alias !== undefined ? { alias: record.alias } : {}),
      mainIdtfs: record.mainIdtfs,
      connector: record.connector,
      attrs: record.attrs,
      beginTargetId: record.beginTargetId,
      endTargetId: record.endTargetId,
      scopeId: record.scopeId,
    });
  }

  const finalScopes = new Map<string, ScopePlan>();
  for (const [id, plan] of scopePlans) {
    finalScopes.set(id, {
      nodeIds: [...plan.nodeIds],
      contourIds: [...plan.contourIds],
      contourStage: [...plan.contourStage],
      pairsBeforeContours: [...plan.pairsBeforeContours],
      pairsAfterContours: [...plan.pairsAfterContours],
    });
  }

  return { nodes, contours, pairs: finalPairs, scopes: finalScopes, canonicalNodeMap, scopeOfElement, warnings };
}

/** Returns `[NO_PARENT, ..., scopeId]` from root down to `scopeId`. */
function ancestorChain(
  scopeId: string,
  contourIds: ReadonlySet<string>,
  scopeOfElement: ReadonlyMap<string, string>,
): string[] {
  const reversed: string[] = [];
  let current = scopeId;
  while (current !== NO_PARENT && contourIds.has(current)) {
    reversed.push(current);
    current = scopeOfElement.get(current) ?? NO_PARENT;
  }
  reversed.push(NO_PARENT);
  return reversed.reverse();
}

function buildScopeItemGraph(
  pairRecords: ReadonlyMap<string, MutablePair>,
  depsOf: ReadonlyMap<string, ReadonlySet<string>>,
  chainOf: (scopeId: string) => readonly string[],
): {
  depsByScope: Map<string, Map<string, Set<string>>>;
  causesByScope: Map<string, Map<string, string[]>>;
} {
  const depsByScope = new Map<string, Map<string, Set<string>>>();
  const causesByScope = new Map<string, Map<string, string[]>>();

  for (const record of pairRecords.values()) {
    for (const depId of depsOf.get(record.element.id) ?? []) {
      const depRecord = pairRecords.get(depId);
      if (depRecord === undefined) continue;
      const uChain = chainOf(record.scopeId);
      const dChain = chainOf(depRecord.scopeId);
      let div = 0;
      while (div < uChain.length && div < dChain.length && uChain[div] === dChain[div]) div++;
      const lca = uChain[div - 1];
      if (lca === undefined) continue;
      const userItem = uChain[div] !== undefined ? `c:${uChain[div]}` : `p:${record.element.id}`;
      const depItem = dChain[div] !== undefined ? `c:${dChain[div]}` : `p:${depRecord.element.id}`;
      if (userItem === depItem) continue;

      let depsMap = depsByScope.get(lca);
      if (depsMap === undefined) {
        depsMap = new Map();
        depsByScope.set(lca, depsMap);
      }
      let set = depsMap.get(userItem);
      if (set === undefined) {
        set = new Set();
        depsMap.set(userItem, set);
      }
      set.add(depItem);

      let causesMap = causesByScope.get(lca);
      if (causesMap === undefined) {
        causesMap = new Map();
        causesByScope.set(lca, causesMap);
      }
      const edgeKey = `${userItem}\0${depItem}`;
      let causeList = causesMap.get(edgeKey);
      if (causeList === undefined) {
        causeList = [];
        causesMap.set(edgeKey, causeList);
      }
      causeList.push(record.element.id);
    }
  }

  return { depsByScope, causesByScope };
}

function dropPairAndDependents(pairRecords: Map<string, MutablePair>, victimId: string, warnings: string[]): void {
  const dropped = new Set<string>([victimId]);
  pairRecords.delete(victimId);
  warnings.push(`Pair "${victimId}": cyclic cross-contour alias dependency, skipped`);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, rec] of pairRecords) {
      if (dropped.has(rec.beginTargetId) || dropped.has(rec.endTargetId)) {
        pairRecords.delete(id);
        dropped.add(id);
        warnings.push(`Pair "${id}": references skipped pair, skipped`);
        changed = true;
      }
    }
  }
}

function collectReachable(seeds: readonly string[], adj: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const visited = new Set<string>();
  const stack: string[] = [];
  for (const seed of seeds) {
    for (const next of adj.get(seed) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return visited;
}

/**
 * Unified topological ordering of pairs and child contours per scope via LCA:
 * interleaves dependent `@pair_N` aliases between contours when acyclic (C5), and breaks
 * true cross-contour alias cycles by dropping the minimal cycle-closing pair with a warning.
 */
function orderPairsAndContours(
  pairRecords: Map<string, MutablePair>,
  contourIds: ReadonlySet<string>,
  scopeOfElement: ReadonlyMap<string, string>,
  scopePlans: Map<string, MutableScopePlan>,
  warnings: string[],
): void {
  const chainCache = new Map<string, string[]>();
  const chainOf = (scopeId: string): string[] => {
    let chain = chainCache.get(scopeId);
    if (chain === undefined) {
      chain = ancestorChain(scopeId, contourIds, scopeOfElement);
      chainCache.set(scopeId, chain);
    }
    return chain;
  };

  for (;;) {
    const depsOf = buildPairDeps(pairRecords);
    const { ordered: topoOrder } = topoSort([...pairRecords.keys()], (id) => depsOf.get(id) ?? []);
    const { depsByScope, causesByScope } = buildScopeItemGraph(pairRecords, depsOf, chainOf);

    const pairsByScope = new Map<string, string[]>();
    for (const pid of topoOrder) {
      const rec = pairRecords.get(pid);
      if (rec === undefined) continue;
      let list = pairsByScope.get(rec.scopeId);
      if (list === undefined) {
        list = [];
        pairsByScope.set(rec.scopeId, list);
      }
      list.push(pid);
    }

    const orderedByScope = new Map<string, string[]>();
    let brokeCycle = false;

    for (const [scopeId, plan] of scopePlans) {
      const scopePairs = pairsByScope.get(scopeId) ?? [];
      const items = [...plan.contourIds.map((id) => `c:${id}`), ...scopePairs.map((id) => `p:${id}`)];
      const localDeps = depsByScope.get(scopeId);
      const { ordered, cyclic } = topoSort(items, (item) => localDeps?.get(item) ?? []);
      if (cyclic.length === 0) {
        orderedByScope.set(scopeId, ordered);
        continue;
      }

      const cyclicSet = new Set(cyclic);
      const causesMap = causesByScope.get(scopeId);
      let victimId: string | undefined;
      if (localDeps !== undefined && causesMap !== undefined) {
        for (const u of cyclic) {
          for (const d of localDeps.get(u) ?? []) {
            if (!cyclicSet.has(d)) continue;
            if (!u.startsWith('c:') && !d.startsWith('c:')) continue;
            const list = causesMap.get(`${u}\0${d}`);
            if (list !== undefined && list.length > 0) {
              victimId = list[list.length - 1];
            }
          }
        }
      }
      if (victimId === undefined) {
        // Fallback: shouldn't happen since pair graph is acyclic, but guarantee termination.
        const firstCyclicPair = cyclic.find((it) => it.startsWith('p:'))?.slice(2);
        if (firstCyclicPair === undefined) break;
        victimId = firstCyclicPair;
      }
      dropPairAndDependents(pairRecords, victimId, warnings);
      brokeCycle = true;
      break;
    }

    if (brokeCycle) continue;

    for (const [scopeId, plan] of scopePlans) {
      const scopePairs = pairsByScope.get(scopeId) ?? [];
      const ordered = orderedByScope.get(scopeId) ?? [];
      const localDeps = depsByScope.get(scopeId) ?? new Map<string, Set<string>>();
      const localRevDeps = new Map<string, Set<string>>();
      for (const [u, deps] of localDeps) {
        for (const d of deps) {
          let rev = localRevDeps.get(d);
          if (rev === undefined) {
            rev = new Set();
            localRevDeps.set(d, rev);
          }
          rev.add(u);
        }
      }

      const contourItemSeeds = plan.contourIds.map((id) => `c:${id}`);
      const neededByContour = collectReachable(contourItemSeeds, localDeps);
      const dependsOnContour = collectReachable(contourItemSeeds, localRevDeps);

      plan.pairsBeforeContours = [];
      plan.pairsAfterContours = [];
      const betweenPairItems = new Set<string>();
      for (const pid of scopePairs) {
        const key = `p:${pid}`;
        const needed = neededByContour.has(key);
        const depOnC = dependsOnContour.has(key);
        if (needed && !depOnC) {
          plan.pairsBeforeContours.push(pid);
        } else if (needed && depOnC) {
          betweenPairItems.add(key);
        } else {
          plan.pairsAfterContours.push(pid);
        }
      }

      const stage: ScopeContourStageItem[] = [];
      const nextContours: string[] = [];
      for (const item of ordered) {
        if (item.startsWith('c:')) {
          const cid = item.slice(2);
          stage.push({ kind: 'contour', id: cid });
          nextContours.push(cid);
        } else if (betweenPairItems.has(item)) {
          stage.push({ kind: 'pair', id: item.slice(2) });
        }
      }
      plan.contourIds = nextContours;
      plan.contourStage = stage;
    }
    break;
  }
}
