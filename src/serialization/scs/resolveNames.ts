/*
 * Canonical node deduplication, contour scope resolution, and deterministic SCs identifier
 * assignment (`..node_N`, `.._node_N`, `..contour_N`) for SCs export.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument, ScgNode } from '../../core/model.ts';
import { ScType } from '../../core/types.ts';
import {
  isDeprecatedReservedKeynode,
  isScsIdtfConst,
  isValidScsSystemIdtf,
  isValidScsUrlLiteral,
  mapNodeToScs,
  SCS_RESERVED_KEYNODES,
} from './mapping.ts';
import {
  collectElementMainIdtfs,
  type MutableScopePlan,
  type ResolvedContour,
  type ResolvedNode,
} from './resolveTypes.ts';

function createEmptyScopePlan(): MutableScopePlan {
  return { nodeIds: [], contourIds: [], contourStage: [], pairsBeforeContours: [], pairsAfterContours: [] };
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

/**
 * Maps every node id to its canonical semantic node id: first follows `visualAliasOfId`,
 * then deduplicates legacy GWF constant nodes sharing exact `(scType, mainIdtfs)`.
 */
export function buildCanonicalNodeMap(
  doc: ScgDocument,
  mappedKeynodes: ReadonlyMap<string, string>,
  drawnMainIdtfs: ReadonlyMap<string, Record<string, string>>,
  warnings?: string[],
): Map<string, string> {
  const warnedAliasCycles = new Set<string>();
  const explicitCanon = (id: string): string => {
    const path: string[] = [id];
    const indexById = new Map<string, number>([[id, 0]]);
    let current = id;
    for (;;) {
      const el = doc.elements.get(current);
      if (el?.kind !== 'node' || el.visualAliasOfId === undefined) return current;
      const next = doc.elements.get(el.visualAliasOfId);
      if (next?.kind !== 'node') return current;
      const cycleStart = indexById.get(next.id);
      if (cycleStart !== undefined) {
        let minId = path[cycleStart]!;
        for (let i = cycleStart + 1; i < path.length; i++) {
          if (path[i]! < minId) minId = path[i]!;
        }
        if (warnings !== undefined && !warnedAliasCycles.has(minId)) {
          warnedAliasCycles.add(minId);
          warnings.push(`Node "${minId}": visualAliasOfId cycle broken`);
        }
        return minId;
      }
      indexById.set(next.id, path.length);
      path.push(next.id);
      current = next.id;
    }
  };

  const firstBySemanticKey = new Map<string, string>();
  const semanticAliasOf = new Map<string, string>();

  // Reserve explicit user nodes with a standard keynode `systemIdtf` per scope so mapped GWF clones reuse them cleanly.
  const explicitStdByIdtf = new Map<string, string>();
  for (const element of doc.elements.values()) {
    if (element.kind !== 'node' || explicitCanon(element.id) !== element.id) continue;
    if (element.content.kind !== 'empty' || !ScType.from(element.scType).isConst()) continue;
    if (element.systemIdtf !== '') {
      const scopedStdKey = `${element.parentId}\0${element.systemIdtf}`;
      if (!explicitStdByIdtf.has(scopedStdKey)) {
        explicitStdByIdtf.set(scopedStdKey, element.id);
      }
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
      const scopedStdKey = `${element.parentId}\0${mappedStd}`;
      const target = explicitStdByIdtf.get(scopedStdKey) ?? firstBySemanticKey.get(`std\0${scopedStdKey}`);
      if (target === undefined) {
        firstBySemanticKey.set(`std\0${scopedStdKey}`, element.id);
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
        key = `main\0${element.parentId}\0${element.scType}\0${entriesKey}`;
      }
    } else if (isValidScsSystemIdtf(element.systemIdtf) && !isDeprecatedReservedKeynode(element.systemIdtf)) {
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

/** Validates contour parent chains (breaking cycles to root) and initializes empty `ScopePlan` buckets. */
export function resolveScopes(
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

  // Contours taking part in a parentId cycle leave the cycle and move to the top level;
  // non-cyclic children pointing into a cycle keep their valid parent contour.
  const cyclicContours = new Set<string>();
  for (const element of doc.elements.values()) {
    if (element.kind !== 'contour') continue;
    const indexById = new Map<string, number>([[element.id, 0]]);
    let step = 1;
    let current = element.parentId;
    while (contourIds.has(current)) {
      const cycleStart = indexById.get(current);
      if (cycleStart !== undefined) {
        if (cycleStart === 0) {
          cyclicContours.add(element.id);
          warnings.push(`Contour "${element.id}": parent cycle broken, moved to top level`);
        }
        break;
      }
      indexById.set(current, step++);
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

/** Assigns collision-free SCs system IDs (`..node_N`, `..contour_N`, etc.) and collects `mainIdtfs` per node/contour. */
export function resolveNodesAndContours(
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
  const blockedStdIdtfs = new Set<string>();
  const usedIds = new Set<string>();
  for (const element of doc.elements.values()) {
    if (
      element.kind === 'node' &&
      (canonicalNodeMap.get(element.id) !== element.id || isRedundantLinkSystemIdtf(element))
    ) {
      continue;
    }
    if (element.kind === 'node' || element.kind === 'contour') {
      const disallowedReserved =
        element.kind === 'node' && element.content.kind === 'empty'
          ? isDeprecatedReservedKeynode(element.systemIdtf)
          : SCS_RESERVED_KEYNODES.has(element.systemIdtf);
      if (isValidScsSystemIdtf(element.systemIdtf) && !disallowedReserved) {
        usedIds.add(element.systemIdtf);
        if (element.kind === 'contour' || element.content.kind !== 'empty' || !ScType.from(element.scType).isConst()) {
          blockedStdIdtfs.add(element.systemIdtf);
        }
      }
    }
  }
  for (const stdId of mappedKeynodes.values()) {
    if (!blockedStdIdtfs.has(stdId)) usedIds.add(stdId);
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
      if (stdKeynode !== undefined && !blockedStdIdtfs.has(stdKeynode)) {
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
      const isEffectiveUrl = element.content.kind === 'url' && isValidScsUrlLiteral(element.content.data);
      const idConstancy: 'const' | 'var' = isEffectiveUrl ? 'const' : mapped.constancy;
      const disallowedReserved =
        element.content.kind === 'empty'
          ? isDeprecatedReservedKeynode(effectiveSystemIdtf)
          : SCS_RESERVED_KEYNODES.has(effectiveSystemIdtf);

      let scsId: string;
      if (effectiveSystemIdtf === '') {
        scsId = allocNodeId(idConstancy);
      } else if (
        isValidScsSystemIdtf(effectiveSystemIdtf) &&
        !disallowedReserved &&
        isScsIdtfConst(effectiveSystemIdtf) === (idConstancy === 'const')
      ) {
        scsId = effectiveSystemIdtf;
      } else {
        scsId = allocNodeId(idConstancy);
        if (!mainIdtfs.some((entry) => entry.text === effectiveSystemIdtf)) {
          mainIdtfs.push({ text: effectiveSystemIdtf });
        }
        const why = !isValidScsSystemIdtf(effectiveSystemIdtf)
          ? 'is not a valid SCs system identifier'
          : disallowedReserved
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
