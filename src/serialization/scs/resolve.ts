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

export function resolveDocumentForScs(doc: ScgDocument, options: ScsResolveOptions = {}): ResolvedScsDocument {
  const warnings: string[] = [];

  const mappedKeynodes = options.mapStandardKeynodes ? collectMappedStandardKeynodes(doc) : new Map<string, string>();
  const drawnMainIdtfs = options.mapStandardKeynodes
    ? collectDrawnMainIdtfs(doc, mappedKeynodes)
    : new Map<string, Record<string, string>>();
  const canonicalNodeMap = buildCanonicalNodeMap(doc, mappedKeynodes, drawnMainIdtfs);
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

function orderPairsAndContours(
  pairRecords: Map<string, MutablePair>,
  contourIds: ReadonlySet<string>,
  scopeOfElement: ReadonlyMap<string, string>,
  scopePlans: Map<string, MutableScopePlan>,
  warnings: string[],
): void {
  const depsOf = buildPairDeps(pairRecords);
  const documentOrder = [...pairRecords.keys()];
  const { ordered: topoOrder } = topoSort(documentOrder, (id) => depsOf.get(id) ?? []);

  const dependentsOf = new Map<string, string[]>();
  for (const id of topoOrder) {
    const deps = depsOf.get(id);
    if (deps === undefined) continue;
    for (const dep of deps) {
      if (!pairRecords.has(dep)) continue;
      let list = dependentsOf.get(dep);
      if (list === undefined) {
        list = [];
        dependentsOf.set(dep, list);
      }
      list.push(id);
    }
  }

  const isDescendantScope = (candidateScope: string, ancestorScope: string): boolean => {
    if (candidateScope === ancestorScope) return false;
    let current = candidateScope;
    while (contourIds.has(current)) {
      current = scopeOfElement.get(current) ?? NO_PARENT;
      if (current === ancestorScope) return true;
      if (current === NO_PARENT) return false;
    }
    return false;
  };

  // Compute transitive dependents and transitive dependencies for each surviving pair.
  const transitiveDependents = new Map<string, Set<string>>();
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i];
    if (id === undefined) continue;
    const set = new Set<string>();
    const direct = dependentsOf.get(id);
    if (direct !== undefined) {
      for (const dependent of direct) {
        set.add(dependent);
        const deeper = transitiveDependents.get(dependent);
        if (deeper !== undefined) for (const deep of deeper) set.add(deep);
      }
    }
    transitiveDependents.set(id, set);
  }

  const transitiveDeps = new Map<string, Set<string>>();
  for (const id of topoOrder) {
    const set = new Set<string>();
    const direct = depsOf.get(id);
    if (direct !== undefined) {
      for (const dep of direct) {
        if (!pairRecords.has(dep)) continue;
        set.add(dep);
        const deeper = transitiveDeps.get(dep);
        if (deeper !== undefined) for (const deep of deeper) set.add(deep);
      }
    }
    transitiveDeps.set(id, set);
  }

  // Pairs with a transitive dependent in a descendant scope must be emitted before the
  // child contours, unless they themselves depend on a pair inside a descendant contour.
  const beforeContours = new Set<string>();
  const cannotBeforeContours = new Set<string>();
  for (const id of topoOrder) {
    const record = pairRecords.get(id);
    if (record === undefined) continue;
    const deps = transitiveDeps.get(id);
    if (deps === undefined) continue;
    for (const dep of deps) {
      const depRecord = pairRecords.get(dep);
      if (depRecord !== undefined && isDescendantScope(depRecord.scopeId, record.scopeId)) {
        cannotBeforeContours.add(id);
        break;
      }
    }
  }

  for (const id of topoOrder) {
    const record = pairRecords.get(id);
    if (record === undefined) continue;
    const dependents = transitiveDependents.get(id);
    if (dependents === undefined) continue;
    let neededInDescendant = false;
    for (const dependent of dependents) {
      const dependentRecord = pairRecords.get(dependent);
      if (dependentRecord !== undefined && isDescendantScope(dependentRecord.scopeId, record.scopeId)) {
        neededInDescendant = true;
        break;
      }
    }
    if (!neededInDescendant) continue;
    if (cannotBeforeContours.has(id)) {
      warnings.push(
        `Pair "${id}": depends on a child contour pair while referenced by another child contour; cannot place before contours`,
      );
      continue;
    }
    beforeContours.add(id);
  }

  const propagateBefore = (id: string): void => {
    const record = pairRecords.get(id);
    if (record === undefined) return;
    const deps = depsOf.get(id);
    if (deps === undefined) return;
    for (const dep of deps) {
      const depRecord = pairRecords.get(dep);
      if (depRecord === undefined || depRecord.scopeId !== record.scopeId || beforeContours.has(dep)) continue;
      if (cannotBeforeContours.has(dep)) continue;
      beforeContours.add(dep);
      propagateBefore(dep);
    }
  };
  for (const id of [...beforeContours]) propagateBefore(id);

  for (const id of topoOrder) {
    const record = pairRecords.get(id);
    if (record === undefined) continue;
    const plan = scopePlans.get(record.scopeId);
    if (plan === undefined) continue;
    if (beforeContours.has(id)) plan.pairsBeforeContours.push(id);
    else plan.pairsAfterContours.push(id);
  }

  /*
   * Cross-scope pair references between unrelated scopes: find the lowest common
   * ancestor (LCA) of userScope and declaredScope; the child branch of LCA containing
   * declaredScope must be emitted before the child branch containing userScope.
   */
  const contourDepsByLca = new Map<string, Map<string, Set<string>>>();
  const chainCache = new Map<string, string[]>();
  const chainOf = (scopeId: string): string[] => {
    let chain = chainCache.get(scopeId);
    if (chain === undefined) {
      chain = ancestorChain(scopeId, contourIds, scopeOfElement);
      chainCache.set(scopeId, chain);
    }
    return chain;
  };

  const addSiblingConstraint = (userScope: string, declaredScope: string): void => {
    if (userScope === declaredScope) return;
    if (isDescendantScope(declaredScope, userScope) || isDescendantScope(userScope, declaredScope)) return;
    const userChain = chainOf(userScope);
    const declChain = chainOf(declaredScope);
    let div = 0;
    while (div < userChain.length && div < declChain.length && userChain[div] === declChain[div]) {
      div++;
    }
    const lca = userChain[div - 1];
    const userBranch = userChain[div];
    const declBranch = declChain[div];
    if (lca === undefined || userBranch === undefined || declBranch === undefined) return;

    let byContour = contourDepsByLca.get(lca);
    if (byContour === undefined) {
      byContour = new Map();
      contourDepsByLca.set(lca, byContour);
    }
    let deps = byContour.get(userBranch);
    if (deps === undefined) {
      deps = new Set();
      byContour.set(userBranch, deps);
    }
    deps.add(declBranch);
  };

  for (const record of pairRecords.values()) {
    const deps = depsOf.get(record.element.id);
    if (deps === undefined) continue;
    for (const dep of deps) {
      const depRecord = pairRecords.get(dep);
      if (depRecord !== undefined) addSiblingConstraint(record.scopeId, depRecord.scopeId);
    }
  }

  for (const [scopeId, plan] of scopePlans) {
    if (plan.contourIds.length < 2) continue;
    const byContour = contourDepsByLca.get(scopeId);
    if (byContour === undefined) continue;
    const { ordered, cyclic } = topoSort(plan.contourIds, (id) => byContour.get(id) ?? []);
    if (cyclic.length === 0) {
      plan.contourIds = ordered;
    } else {
      for (const contour of cyclic) {
        warnings.push(`Contour "${contour}": circular contour ordering in scope "${scopeId}", keeping document order`);
      }
    }
  }
}
