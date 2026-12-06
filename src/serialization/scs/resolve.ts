/*
 * Resolves an SCg document into the shape the SCs writer needs: scope tree (contours),
 * element names, multilingual `nrel_main_idtf` entries, attribute folding into level-4
 * predicates, bus-to-owner resolution, and a globally consistent order of pairs.
 */

import { NO_PARENT } from '../../core/document.ts';
import { topoSort } from '../../core/graph.ts';
import {
  isLegacyTemporalFuzzyPair,
  type ScgContour,
  type ScgDocument,
  type ScgElement,
  type ScgNode,
  type ScgPair,
} from '../../core/model.ts';
import { ScType } from '../../core/types.ts';
import { isScsIdtfConst, isValidScsSystemIdtf, mapNodeToScs, mapPairToScs, SCS_RESERVED_KEYNODES } from './mapping.ts';
import { collectDrawnMainIdtfs, collectMappedStandardKeynodes } from './standardKeynodes.ts';

export interface ScsResolveOptions {
  /** Map canonical OSTIS standard node labels (e.g. `основной sc-идентификатор*`) to `nrel_*`/`rrel_*`/`lang_*`. */
  readonly mapStandardKeynodes?: boolean;
}

export interface ResolvedMainIdtf {
  readonly text: string;
  /** Language system identifier (e.g. `lang_ru`, `lang_en`), or undefined for untagged fallback. */
  readonly lang?: string;
}

export interface ResolvedPairAttr {
  /** Canonical resolved node id of the attribute (always a non-link node). */
  readonly attrNodeId: string;
  /** True for `::` (`VarPermPosArc`), false for `:` (`ConstPermPosArc`). */
  readonly isVar: boolean;
}

export interface ResolvedNode {
  readonly element: ScgNode;
  readonly scsId: string;
  readonly hasExplicitSystemIdtf: boolean;
  readonly mappedStandardKeynode?: boolean;
  readonly constancy: 'const' | 'var';
  readonly keynode: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  readonly isLink: boolean;
  /** Contour id the node lies in, or NO_PARENT. */
  readonly scopeId: string;
}

export interface ResolvedContour {
  readonly element: ScgContour;
  readonly scsId: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  /** Parent contour id, or NO_PARENT. */
  readonly scopeId: string;
}

export interface ResolvedPair {
  readonly element: ScgPair;
  /** e.g. "@pair_1", assigned when referenced by a non-folded pair or carrying `mainIdtfs`. */
  readonly alias?: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  readonly connector: string;
  /** Level-4 attributes folded onto this pair (`attr:` / `attr::`). */
  readonly attrs: readonly ResolvedPairAttr[];
  /** Resolved element id (never a bus id or visual alias clone). */
  readonly beginTargetId: string;
  readonly endTargetId: string;
  readonly scopeId: string;
}

export interface ScopePlan {
  readonly nodeIds: string[];
  readonly contourIds: string[];
  /** Pairs in this scope emitted BEFORE child contours (a pair inside a child contour references their @alias). */
  readonly pairsBeforeContours: string[];
  /** Remaining pairs in this scope, in topological order. */
  readonly pairsAfterContours: string[];
}

export interface ResolvedScsDocument {
  readonly nodes: Map<string, ResolvedNode>;
  readonly contours: Map<string, ResolvedContour>;
  readonly pairs: Map<string, ResolvedPair>;
  /** Keyed by NO_PARENT and by every contour id. */
  readonly scopes: Map<string, ScopePlan>;
  readonly warnings: string[];
}

interface MutableScopePlan {
  nodeIds: string[];
  contourIds: string[];
  pairsBeforeContours: string[];
  pairsAfterContours: string[];
}

interface MutablePair {
  readonly element: ScgPair;
  readonly connector: string;
  readonly beginTargetId: string;
  readonly endTargetId: string;
  readonly scopeId: string;
  readonly mainIdtfs: ResolvedMainIdtf[];
  readonly attrs: ResolvedPairAttr[];
  alias?: string;
}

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

  return { nodes, contours, pairs: finalPairs, scopes: finalScopes, warnings };
}

/* ----------------------------------------------------------- helpers */

function createEmptyScopePlan(): MutableScopePlan {
  return { nodeIds: [], contourIds: [], pairsBeforeContours: [], pairsAfterContours: [] };
}

function isTextLikeLink(element: ScgNode): boolean {
  return (
    element.content.data.length > 0 &&
    (element.content.kind === 'string' ||
      element.content.kind === 'int' ||
      element.content.kind === 'real' ||
      element.content.kind === 'url')
  );
}

function isRedundantLinkSystemIdtf(element: ScgNode): boolean {
  return isTextLikeLink(element) && element.systemIdtf === element.content.data;
}

/** Collects non-empty multilingual identifiers in deterministic order (`lang_ru`, `lang_en`, others sorted). */
function collectElementMainIdtfs(element: ScgElement, ownerLabel: string, warnings: string[]): ResolvedMainIdtf[] {
  const entries: ResolvedMainIdtf[] = [];
  const otherLangs = Object.keys(element.mainIdtfs)
    .filter((lang) => lang !== 'lang_ru' && lang !== 'lang_en')
    .sort((a, b) => a.localeCompare(b));
  const orderedLangs = ['lang_ru', 'lang_en', ...otherLangs];

  for (const lang of orderedLangs) {
    const value = Object.hasOwn(element.mainIdtfs, lang) ? element.mainIdtfs[lang] : undefined;
    if (value === undefined || value.length === 0) continue;
    if (isValidScsSystemIdtf(lang)) {
      entries.push({ text: value, lang });
    } else {
      warnings.push(`${ownerLabel}: invalid language system identifier "${lang}"; exported without language tag`);
      entries.push({ text: value });
    }
  }
  return entries;
}

/**
 * Maps every node id to its canonical semantic node id: first follows `visualAliasOfId`,
 * then deduplicates legacy GWF constant nodes sharing exact `(scType, mainIdtfs)`.
 */
function buildCanonicalNodeMap(
  doc: ScgDocument,
  mappedKeynodes: ReadonlyMap<string, string>,
  drawnMainIdtfs: ReadonlyMap<string, Record<string, string>>,
): Map<string, string> {
  const explicitCanon = (id: string): string => {
    const seen = new Set<string>([id]);
    let current = id;
    for (;;) {
      const el = doc.elements.get(current);
      if (el?.kind !== 'node' || el.visualAliasOfId === undefined) return current;
      const next = doc.elements.get(el.visualAliasOfId);
      if (next?.kind !== 'node' || seen.has(next.id)) return current;
      seen.add(next.id);
      current = next.id;
    }
  };

  const firstBySemanticKey = new Map<string, string>();
  const semanticAliasOf = new Map<string, string>();

  // Reserve explicit user nodes with a standard keynode `systemIdtf` so mapped GWF clones can reuse them cleanly.
  const explicitStdByIdtf = new Map<string, string>();
  for (const element of doc.elements.values()) {
    if (element.kind !== 'node' || explicitCanon(element.id) !== element.id) continue;
    if (element.systemIdtf !== '' && !explicitStdByIdtf.has(element.systemIdtf)) {
      explicitStdByIdtf.set(element.systemIdtf, element.id);
    }
  }

  for (const element of doc.elements.values()) {
    if (element.kind !== 'node') continue;
    if (explicitCanon(element.id) !== element.id) continue;
    if (element.content.kind !== 'empty' || !ScType.from(element.scType).isConst()) {
      continue;
    }

    const mappedStd = mappedKeynodes.get(element.id);
    if (mappedStd !== undefined) {
      const target = explicitStdByIdtf.get(mappedStd) ?? firstBySemanticKey.get(`std\0${mappedStd}`);
      if (target === undefined) {
        firstBySemanticKey.set(`std\0${mappedStd}`, element.id);
      } else if (target !== element.id) {
        semanticAliasOf.set(element.id, target);
      }
      continue;
    }

    const combinedMain: Record<string, string> = {
      ...element.mainIdtfs,
      ...(drawnMainIdtfs.get(element.id) ?? {}),
    };
    const entries = Object.entries(combinedMain)
      .filter(([, val]) => val.length > 0)
      .sort(([langA], [langB]) => langA.localeCompare(langB));
    const entriesKey = entries.map(([lang, val]) => `${lang}\x01${val}`).join('\0');

    let key: string | undefined;
    if (element.systemIdtf === '') {
      if (entries.length > 0) {
        key = `main\0${element.scType}\0${entriesKey}`;
      }
    } else if (isValidScsSystemIdtf(element.systemIdtf) && !SCS_RESERVED_KEYNODES.has(element.systemIdtf)) {
      key = `sys\0${element.parentId}\0${element.scType}\0${element.systemIdtf}\0${entriesKey}`;
    }
    if (key === undefined) continue;

    const existing = firstBySemanticKey.get(key);
    if (existing === undefined) {
      firstBySemanticKey.set(key, element.id);
    } else {
      semanticAliasOf.set(element.id, existing);
    }
  }

  const resolvedMap = new Map<string, string>();
  for (const element of doc.elements.values()) {
    if (element.kind !== 'node') continue;
    const explicit = explicitCanon(element.id);
    resolvedMap.set(element.id, semanticAliasOf.get(explicit) ?? explicit);
  }
  return resolvedMap;
}

function resolveScopes(
  doc: ScgDocument,
  warnings: string[],
): {
  contourIds: Set<string>;
  scopeOfElement: Map<string, string>;
  scopePlans: Map<string, MutableScopePlan>;
} {
  const contourIds = new Set<string>();
  for (const element of doc.elements.values()) {
    if (element.kind === 'contour') contourIds.add(element.id);
  }

  // Contours taking part in a parentId cycle leave the cycle and move to the top level.
  const cyclicContours = new Set<string>();
  for (const element of doc.elements.values()) {
    if (element.kind !== 'contour') continue;
    const visited = new Set<string>([element.id]);
    let current = element.parentId;
    while (contourIds.has(current)) {
      if (visited.has(current)) {
        cyclicContours.add(element.id);
        warnings.push(`Contour "${element.id}": parent cycle broken, moved to top level`);
        break;
      }
      visited.add(current);
      const parent = doc.elements.get(current);
      if (parent?.kind !== 'contour') break;
      current = parent.parentId;
    }
  }

  // Every element: a valid contour parent defines its scope, everything else is top level.
  const scopeOfElement = new Map<string, string>();
  for (const element of doc.elements.values()) {
    if (cyclicContours.has(element.id)) {
      scopeOfElement.set(element.id, NO_PARENT);
      continue;
    }
    if (element.parentId === NO_PARENT || !contourIds.has(element.parentId)) {
      scopeOfElement.set(element.id, NO_PARENT);
      if (element.parentId !== NO_PARENT) {
        warnings.push(`Element "${element.id}": missing parent contour "${element.parentId}", moved to top level`);
      }
      continue;
    }
    scopeOfElement.set(element.id, element.parentId);
  }

  const scopePlans = new Map<string, MutableScopePlan>();
  scopePlans.set(NO_PARENT, createEmptyScopePlan());
  for (const id of contourIds) scopePlans.set(id, createEmptyScopePlan());

  return { contourIds, scopeOfElement, scopePlans };
}

function resolveNodesAndContours(
  doc: ScgDocument,
  canonicalNodeMap: ReadonlyMap<string, string>,
  mappedKeynodes: ReadonlyMap<string, string>,
  scopeOfElement: ReadonlyMap<string, string>,
  scopePlans: ReadonlyMap<string, MutableScopePlan>,
  warnings: string[],
): {
  nodes: Map<string, ResolvedNode>;
  contours: Map<string, ResolvedContour>;
} {
  const usedIds = new Set<string>(mappedKeynodes.values());
  for (const element of doc.elements.values()) {
    if (
      element.kind === 'node' &&
      (canonicalNodeMap.get(element.id) !== element.id || isRedundantLinkSystemIdtf(element))
    ) {
      continue;
    }
    if (
      (element.kind === 'node' || element.kind === 'contour') &&
      isValidScsSystemIdtf(element.systemIdtf) &&
      !SCS_RESERVED_KEYNODES.has(element.systemIdtf)
    ) {
      usedIds.add(element.systemIdtf);
    }
  }

  let nodeCounter = 0;
  let contourCounter = 0;
  const allocNodeId = (constancy: 'const' | 'var'): string => {
    for (;;) {
      nodeCounter++;
      const name = constancy === 'var' ? `.._node_${nodeCounter}` : `..node_${nodeCounter}`;
      if (!usedIds.has(name)) {
        usedIds.add(name);
        return name;
      }
    }
  };
  const allocContourId = (): string => {
    for (;;) {
      contourCounter++;
      const name = `..contour_${contourCounter}`;
      if (!usedIds.has(name)) {
        usedIds.add(name);
        return name;
      }
    }
  };

  const nodes = new Map<string, ResolvedNode>();
  const contours = new Map<string, ResolvedContour>();

  for (const element of doc.elements.values()) {
    const scopeId = scopeOfElement.get(element.id) ?? NO_PARENT;
    const plan = scopePlans.get(scopeId);

    if (element.kind === 'node') {
      if (canonicalNodeMap.get(element.id) !== element.id) continue;
      const mapped = mapNodeToScs(element.scType);
      if (mapped.warning !== undefined) warnings.push(`Node "${element.id}": ${mapped.warning}`);

      const stdKeynode = mappedKeynodes.get(element.id);
      if (stdKeynode !== undefined) {
        nodes.set(element.id, {
          element,
          scsId: stdKeynode,
          hasExplicitSystemIdtf: true,
          mappedStandardKeynode: true,
          constancy: mapped.constancy,
          keynode: mapped.keynode,
          mainIdtfs: [],
          isLink: false,
          scopeId,
        });
        plan?.nodeIds.push(element.id);
        continue;
      }

      const rawMainIdtfs = collectElementMainIdtfs(element, `Node "${element.id}"`, warnings);
      const mainIdtfs = isTextLikeLink(element)
        ? rawMainIdtfs.filter((entry) => entry.text !== element.content.data)
        : rawMainIdtfs;
      const effectiveSystemIdtf = isRedundantLinkSystemIdtf(element) ? '' : element.systemIdtf;

      let scsId: string;
      if (effectiveSystemIdtf === '') {
        scsId = allocNodeId(mapped.constancy);
      } else if (
        isValidScsSystemIdtf(effectiveSystemIdtf) &&
        !SCS_RESERVED_KEYNODES.has(effectiveSystemIdtf) &&
        isScsIdtfConst(effectiveSystemIdtf) === (mapped.constancy === 'const')
      ) {
        scsId = effectiveSystemIdtf;
      } else {
        scsId = allocNodeId(mapped.constancy);
        if (!mainIdtfs.some((entry) => entry.text === effectiveSystemIdtf)) {
          mainIdtfs.push({ text: effectiveSystemIdtf });
        }
        const why = !isValidScsSystemIdtf(effectiveSystemIdtf)
          ? 'is not a valid SCs system identifier'
          : SCS_RESERVED_KEYNODES.has(effectiveSystemIdtf)
            ? 'is a reserved keynode'
            : 'has a "_" prefix that contradicts the node constancy';
        warnings.push(
          `Node "${element.id}": idtf "${effectiveSystemIdtf}" ${why}; exported as "${scsId}" with nrel_main_idtf`,
        );
      }

      nodes.set(element.id, {
        element,
        scsId,
        hasExplicitSystemIdtf: effectiveSystemIdtf !== '',
        constancy: mapped.constancy,
        keynode: mapped.keynode,
        mainIdtfs,
        isLink: element.content.kind !== 'empty',
        scopeId,
      });
      plan?.nodeIds.push(element.id);
      continue;
    }

    if (element.kind === 'contour') {
      // Contours are constant constructions in SCs, so their names must be const too.
      const mainIdtfs = collectElementMainIdtfs(element, `Contour "${element.id}"`, warnings);
      let scsId: string;
      if (element.systemIdtf === '') {
        scsId = allocContourId();
      } else if (
        isValidScsSystemIdtf(element.systemIdtf) &&
        !SCS_RESERVED_KEYNODES.has(element.systemIdtf) &&
        isScsIdtfConst(element.systemIdtf)
      ) {
        scsId = element.systemIdtf;
      } else {
        scsId = allocContourId();
        if (!mainIdtfs.some((entry) => entry.text === element.systemIdtf)) {
          mainIdtfs.push({ text: element.systemIdtf });
        }
        const why = !isValidScsSystemIdtf(element.systemIdtf)
          ? 'is not a valid SCs system identifier'
          : SCS_RESERVED_KEYNODES.has(element.systemIdtf)
            ? 'is a reserved keynode'
            : 'has a "_" prefix that contradicts contour constancy';
        warnings.push(
          `Contour "${element.id}": idtf "${element.systemIdtf}" ${why}; exported as "${scsId}" with nrel_main_idtf`,
        );
      }
      contours.set(element.id, { element, scsId, mainIdtfs, scopeId });
      plan?.contourIds.push(element.id);
      continue;
    }

    if (element.kind === 'bus') {
      // Buses have no representation in SCs; only their owner matters.
      const owner = doc.elements.get(element.ownerId);
      if (owner?.kind !== 'node') {
        warnings.push(
          `Bus "${element.id}": owner "${element.ownerId}" does not exist or is not a node, the bus is skipped`,
        );
      }
    }
  }

  return { nodes, contours };
}

function buildPairDeps(pairRecords: ReadonlyMap<string, MutablePair>): Map<string, Set<string>> {
  const depsOf = new Map<string, Set<string>>();
  for (const record of pairRecords.values()) {
    const deps = new Set<string>();
    if (pairRecords.has(record.beginTargetId)) deps.add(record.beginTargetId);
    if (pairRecords.has(record.endTargetId)) deps.add(record.endTargetId);
    depsOf.set(record.element.id, deps);
  }
  return depsOf;
}

function resolvePairs(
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
    const mapped = mapPairToScs(element.scType, isLegacyTemporalFuzzyPair(element));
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
    if (attrNode === undefined || attrNode.isLink) continue;
    if (attrPair.scopeId !== basePair.scopeId) continue;
    const isAttrArc =
      (attrPair.element.scType === ScType.ConstPermPosArc.value ||
        attrPair.element.scType === ScType.VarPermPosArc.value) &&
      !isLegacyTemporalFuzzyPair(attrPair.element);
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
