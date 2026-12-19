/*
 * Pair resolution for SCs export: bus-to-owner endpoint resolution, cycle breaking,
 * level-4 attribute folding (`attr:` / `attr::`), parallel pair deduplication,
 * and `@pair_N` alias assignment.
 */

import { NO_PARENT } from '../../core/document.ts';
import { topoSort } from '../../core/graph.ts';
import { hasLegacyTypeHint, type ScgDocument } from '../../core/model.ts';
import { ScType } from '../../core/types.ts';
import { mapPairToScs, SCS_RESERVED_KEYNODES } from './mapping.ts';
import { collectElementMainIdtfs, type MutablePair, type ResolvedNode } from './resolveTypes.ts';

/** Builds the dependency adjacency map among pairs whose begin/end targets are themselves pairs. */
export function buildPairDeps(pairRecords: ReadonlyMap<string, MutablePair>): Map<string, Set<string>> {
  const depsOf = new Map<string, Set<string>>();
  for (const record of pairRecords.values()) {
    const deps = new Set<string>();
    if (pairRecords.has(record.beginTargetId)) deps.add(record.beginTargetId);
    if (pairRecords.has(record.endTargetId)) deps.add(record.endTargetId);
    depsOf.set(record.element.id, deps);
  }
  return depsOf;
}

/** Resolves pair endpoints through buses/aliases, folds level-4 attributes, deduplicates parallel pairs, and assigns `@pair_N` aliases. */
export function resolvePairs(
  doc: ScgDocument,
  nodes: ReadonlyMap<string, ResolvedNode>,
  canonicalNodeMap: ReadonlyMap<string, string>,
  scopeOfElement: ReadonlyMap<string, string>,
  warnings: string[],
): Map<string, MutablePair> {
  const resolveEndpoint = (id: string): string | undefined => {
    const element = doc.elements.get(id);
    if (element === undefined) return undefined;
    if (element.kind === 'bus') {
      const owner = doc.elements.get(element.ownerId);
      return owner?.kind === 'node' ? (canonicalNodeMap.get(owner.id) ?? owner.id) : undefined;
    }
    if (element.kind === 'node') return canonicalNodeMap.get(element.id) ?? element.id;
    return element.id;
  };

  const pairRecords = new Map<string, MutablePair>();
  for (const element of doc.elements.values()) {
    if (element.kind !== 'pair') continue;
    const beginTargetId = resolveEndpoint(element.beginId);
    const endTargetId = resolveEndpoint(element.endId);
    if (beginTargetId === undefined || endTargetId === undefined) {
      const missing = beginTargetId === undefined ? element.beginId : element.endId;
      warnings.push(`Pair "${element.id}": unresolved begin/end "${missing}", skipped`);
      continue;
    }
    const mapped = mapPairToScs(element.scType, hasLegacyTypeHint(element));
    if (mapped.warning !== undefined) warnings.push(`Pair "${element.id}": ${mapped.warning}`);
    const mainIdtfs = collectElementMainIdtfs(element, `Pair "${element.id}"`, warnings);
    if (element.systemIdtf !== '' && !mainIdtfs.some((entry) => entry.text === element.systemIdtf)) {
      mainIdtfs.push({ text: element.systemIdtf });
    }
    pairRecords.set(element.id, {
      element,
      connector: mapped.connector,
      beginTargetId,
      endTargetId,
      scopeId: scopeOfElement.get(element.id) ?? NO_PARENT,
      mainIdtfs,
      attrs: [],
    });
  }

  // Drop pairs referencing another pair that was skipped above, transitively.
  const isSkippedPairRef = (targetId: string): boolean =>
    doc.elements.get(targetId)?.kind === 'pair' && !pairRecords.has(targetId);
  let droppedReference = true;
  while (droppedReference) {
    droppedReference = false;
    for (const [id, record] of pairRecords) {
      if (isSkippedPairRef(record.beginTargetId) || isSkippedPairRef(record.endTargetId)) {
        pairRecords.delete(id);
        warnings.push(`Pair "${id}": references skipped pair, skipped`);
        droppedReference = true;
      }
    }
  }

  // Break cycles before attribute folding so cyclic pairs never get partially folded.
  const depsBeforeFold = buildPairDeps(pairRecords);
  const { cyclic: cyclicPairs } = topoSort([...pairRecords.keys()], (id) => depsBeforeFold.get(id) ?? []);
  for (const id of cyclicPairs) {
    pairRecords.delete(id);
    warnings.push(`Pair "${id}": cyclic pair reference, skipped`);
  }

  // Count incoming references per surviving pair so pairs with incoming edges are never folded.
  const incomingRefCount = new Map<string, number>();
  for (const record of pairRecords.values()) {
    if (pairRecords.has(record.beginTargetId)) {
      incomingRefCount.set(record.beginTargetId, (incomingRefCount.get(record.beginTargetId) ?? 0) + 1);
    }
    if (pairRecords.has(record.endTargetId)) {
      incomingRefCount.set(record.endTargetId, (incomingRefCount.get(record.endTargetId) ?? 0) + 1);
    }
  }

  // Fold simple same-scope attribute arcs (node -> basePair via -> / _->) into level-4 `attr:` / `attr::`.
  for (const element of doc.elements.values()) {
    if (element.kind !== 'pair') continue;
    const attrPair = pairRecords.get(element.id);
    if (attrPair === undefined) continue;
    const basePair = pairRecords.get(attrPair.endTargetId);
    if (basePair === undefined) continue;
    const attrNode = nodes.get(attrPair.beginTargetId);
    if (attrNode === undefined || attrNode.isLink || SCS_RESERVED_KEYNODES.has(attrNode.scsId)) continue;
    if (attrPair.scopeId !== basePair.scopeId) continue;
    const isAttrArc =
      (attrPair.element.scType === ScType.ConstPermPosArc.value ||
        attrPair.element.scType === ScType.VarPermPosArc.value) &&
      !hasLegacyTypeHint(attrPair.element);
    if (!isAttrArc) continue;
    if ((incomingRefCount.get(attrPair.element.id) ?? 0) !== 0) continue;
    if (attrPair.mainIdtfs.length > 0) continue;

    const isVar = attrPair.element.scType === ScType.VarPermPosArc.value;
    const attrScsId = attrNode.scsId;
    if (
      !basePair.attrs.some(
        (existing) =>
          (nodes.get(existing.attrNodeId)?.scsId ?? existing.attrNodeId) === attrScsId && existing.isVar === isVar,
      )
    ) {
      basePair.attrs.push({ attrNodeId: attrPair.beginTargetId, isVar });
    }
    pairRecords.delete(attrPair.element.id);
  }

  // Deduplicate identical parallel pairs inside the same scope (e.g. visual clones in GWF),
  // while keeping any pair referenced by another surviving pair or carrying mainIdtfs.
  const referencedBeforeDedup = new Set<string>();
  for (const record of pairRecords.values()) {
    if (pairRecords.has(record.beginTargetId)) referencedBeforeDedup.add(record.beginTargetId);
    if (pairRecords.has(record.endTargetId)) referencedBeforeDedup.add(record.endTargetId);
  }
  const isProtectedPair = (id: string, record: MutablePair): boolean =>
    referencedBeforeDedup.has(id) || record.mainIdtfs.length > 0;
  const endpointKey = (id: string): string => nodes.get(id)?.scsId ?? id;
  const firstBySig = new Map<string, string>();
  for (const [id, record] of [...pairRecords.entries()]) {
    const attrsKey = record.attrs
      .map((a) => `${nodes.get(a.attrNodeId)?.scsId ?? a.attrNodeId}${a.isVar ? '::' : ':'}`)
      .sort()
      .join('\x01');
    const sig = `${record.scopeId}\0${endpointKey(record.beginTargetId)}\0${record.connector}\0${attrsKey}\0${endpointKey(record.endTargetId)}`;
    const prevId = firstBySig.get(sig);
    if (prevId === undefined) {
      firstBySig.set(sig, id);
      continue;
    }
    const prevRecord = pairRecords.get(prevId);
    if (!isProtectedPair(id, record)) {
      pairRecords.delete(id);
    } else if (prevRecord !== undefined && !isProtectedPair(prevId, prevRecord)) {
      pairRecords.delete(prevId);
      firstBySig.set(sig, id);
    }
  }

  // Recompute references among remaining non-folded pairs and assign @pair_N aliases in document order.
  const referencedPairIds = new Set<string>();
  for (const record of pairRecords.values()) {
    if (pairRecords.has(record.beginTargetId)) referencedPairIds.add(record.beginTargetId);
    if (pairRecords.has(record.endTargetId)) referencedPairIds.add(record.endTargetId);
  }
  let pairAliasCounter = 0;
  for (const element of doc.elements.values()) {
    if (element.kind !== 'pair') continue;
    const record = pairRecords.get(element.id);
    if (record === undefined) continue;
    if (referencedPairIds.has(element.id) || record.mainIdtfs.length > 0) {
      pairAliasCounter++;
      record.alias = `@pair_${pairAliasCounter}`;
    }
  }

  return pairRecords;
}
