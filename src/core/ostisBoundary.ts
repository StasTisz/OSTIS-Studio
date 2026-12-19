/*
 * Pure semantic projection boundary for Phase 2 (`src/ostis/` / sc-memory WebSocket bridge).
 * Headless ES2023 types and projection helpers without any DOM, WebSocket, or `ts-sc-client` dependency:
 * - Collapses visual aliases (`visualAliasOfId`) onto canonical semantic nodes.
 * - Eliminates purely graphical `ScgBus` trunks, resolving endpoints to their owner node.
 * - Projects contours using `CONTOUR_SC_TYPE` (`ConstNodeStructure`) and strictly honors true `scType`.
 */

import { NO_PARENT } from './document.ts';
import { isValidSystemIdtf, type ScgContent, type ScgDocument, type ScgNode } from './model.ts';
import { CONTOUR_SC_TYPE, ScType } from './types.ts';

/** Numeric address of an sc-element in `sc-memory`. */
export type ScAddr = number;

/** Default `sc_node_structure` system identifier receiving pushed top-level elements. */
export const DEFAULT_WORKSPACE_IDTF = 'ostis_studio_workspace';

/** Connection lifecycle state of a live Stage 2 `sc-server` bridge. */
export type ScConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

/** Synchronization mode selected by the user (manual Push/Pull by default, optional live auto-sync). */
export type ScSyncMode = 'manual' | 'live';

/** Element kinds present in the semantic projection (purely graphical buses are excluded). */
export type SemanticElementKind = 'node' | 'pair' | 'contour';

/** Pure OSTIS 0.10 semantic record for one node, pair, or contour ready for `sc-memory` sync. */
export interface SemanticElementProjection {
  readonly id: string;
  readonly kind: SemanticElementKind;
  /** Canonical OSTIS 0.10 bitmask (never uses heuristic `inferredScType`). */
  readonly scType: number;
  readonly systemIdtf: string;
  readonly mainIdtfs: Readonly<Record<string, string>>;
  readonly parentId: string;
  /**
   * Unique valid contour ids containing this canonical node or any of its collapsed
   * `visualAliasOfId` clones so `sc-memory` push preserves every `contour -> element` arc.
   */
  readonly memberContourIds?: readonly string[];
  readonly scAddr?: ScAddr;
  readonly content?: ScgContent;
  readonly beginId?: string;
  readonly endId?: string;
  /** All collapsed `visualAliasOfId` clones pointing to this canonical node. */
  readonly visualAliasIds?: readonly string[];
}

/** Complete semantic projection of an `ScgDocument`, with alias and bus resolution maps. */
export interface SemanticDocumentProjection {
  readonly elements: ReadonlyMap<string, SemanticElementProjection>;
  /** Maps every non-bus element id (including collapsed aliases) to its canonical projected id. */
  readonly canonicalIdByElementId: ReadonlyMap<string, string>;
  /** Maps every omitted `ScgBus` id to the canonical id of its owner node. */
  readonly busOwnerByBusId: ReadonlyMap<string, string>;
}

/** Semantic diff batch describing created, updated, and deleted elements between revisions. */
export interface ScMemoryDelta {
  readonly created: readonly SemanticElementProjection[];
  readonly updated: readonly SemanticElementProjection[];
  readonly deletedIds: readonly string[];
}

/** Options controlling how `computeSemanticDelta` compares two projections. */
export interface ComputeSemanticDeltaOptions {
  /** When `true`, differences in `scAddr` alone do not emit `updated` entries (e.g. after `bindScAddrs`). */
  readonly ignoreScAddr?: boolean;
}

/** Optional targeting overrides for `ScMemorySyncPort` push operations. */
export interface ScMemoryPushOptions {
  /** System identifier of the target `sc_node_structure` workspace for newly pushed top-level elements. */
  readonly workspaceIdtf?: string;
}

/** Summary returned by `ScMemorySyncPort` after pushing a projection or applying a delta. */
export interface ScMemorySyncReport {
  readonly syncedCount: number;
  readonly assignedAddrs: ReadonlyMap<string, ScAddr>;
  readonly warnings: readonly string[];
  /** Active workspace `sc_node_structure` system identifier used for top-level elements, if any. */
  readonly workspaceIdtf?: string;
  /** `true` when applying a remote delta cleared local `CommandHistory` due to overlapping elements. */
  readonly historyReset?: boolean;
  /** Local element ids whose undo/redo history conflicted with an incoming remote delta. */
  readonly historyConflictIds?: readonly string[];
}

/** Incoming change callback invoked by a live `sc-memory` bridge when remote `ScEvent`s occur. */
export type ScMemoryDeltaListener = (delta: ScMemoryDelta) => void;

/** Lifecycle callback invoked when `ScMemorySyncPort.status` changes. */
export type ScConnectionStatusListener = (status: ScConnectionStatus) => void;

/** Classification of an incoming live `sc-memory` server notification. */
export type ScMemoryEventKind = 'element_created' | 'element_updated' | 'element_deleted' | 'content_changed';

/** Live server event wrapping an affected `scAddr` and its translated `ScMemoryDelta`. */
export interface ScMemoryEvent {
  readonly kind: ScMemoryEventKind;
  readonly scAddr: ScAddr;
  readonly delta: ScMemoryDelta;
}

/** Hexagonal port implemented by `src/ostis/` (Stage 2) to synchronize projections with `sc-server`. */
export interface ScMemorySyncPort {
  readonly status: ScConnectionStatus;
  /** Active workspace `sc_node_structure` system identifier (defaults to `DEFAULT_WORKSPACE_IDTF`). */
  readonly workspaceIdtf: string;
  connect(endpointUrl: string): Promise<void>;
  disconnect(): Promise<void>;
  setWorkspaceIdtf?(workspaceIdtf: string): void;
  pushProjection(projection: SemanticDocumentProjection, options?: ScMemoryPushOptions): Promise<ScMemorySyncReport>;
  applyDelta(delta: ScMemoryDelta, options?: ScMemoryPushOptions): Promise<ScMemorySyncReport>;
  /** Optional live subscription hook for Stage 2 incoming `ScEvent` deltas. */
  subscribeDelta?(listener: ScMemoryDeltaListener): () => void;
  /** Optional lifecycle subscription hook for connection status updates. */
  subscribeStatus?(listener: ScConnectionStatusListener): () => void;
}

/** Resolves `visualAliasOfId` chains safely (cycles collapse deterministically to the smallest id in the cycle). */
function resolveCanonicalNodeId(doc: ScgDocument, startId: string): string {
  const path: string[] = [startId];
  const seen = new Set<string>(path);
  let cur = startId;
  for (;;) {
    const el = doc.elements.get(cur);
    if (el?.kind !== 'node' || el.visualAliasOfId === undefined) return cur;
    const next = doc.elements.get(el.visualAliasOfId);
    if (next?.kind !== 'node') return cur;
    if (seen.has(next.id)) {
      const cycleStart = path.indexOf(next.id);
      let minId = path[cycleStart]!;
      for (let i = cycleStart + 1; i < path.length; i++) {
        if (path[i]! < minId) minId = path[i]!;
      }
      return minId;
    }
    seen.add(next.id);
    path.push(next.id);
    cur = next.id;
  }
}

function isLinkScgNode(node: ScgNode): boolean {
  return ScType.from(node.scType).isLink() || node.content.kind !== 'empty';
}

function pickMoreSpecificNodeScType(baseType: number, candidateType: number): number {
  if (candidateType === baseType) return baseType;
  const cand = ScType.from(candidateType);
  if (cand.isLink()) return baseType;
  if (baseType === ScType.Node.value && cand.isNode()) return candidateType;
  if (baseType === ScType.ConstNode.value && cand.isConst()) return candidateType;
  if (baseType === ScType.VarNode.value && cand.isVar()) return candidateType;
  return baseType;
}

/**
 * Projects a graphical `ScgDocument` into clean OSTIS 0.10 semantics ready for `sc-memory` sync:
 * excludes `ScgBus`, merges `visualAliasOfId` clones and non-link nodes sharing a valid `systemIdtf`,
 * resolves `parentId` to valid contours, assigns `CONTOUR_SC_TYPE` to contours, and strictly strips
 * heuristic `inferredScType`.
 */
export function projectDocumentSemantics(doc: ScgDocument): SemanticDocumentProjection {
  const contourIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour') contourIds.add(el.id);
  }

  const aliasRootByNodeId = new Map<string, string>();
  const canonicalBySystemIdtf = new Map<string, string>();
  // Contours (`sc_node_structure`) take precedence when a non-link node references the same valid `systemIdtf`.
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour' && isValidSystemIdtf(el.systemIdtf) && !canonicalBySystemIdtf.has(el.systemIdtf)) {
      canonicalBySystemIdtf.set(el.systemIdtf, el.id);
    }
  }
  for (const el of doc.elements.values()) {
    if (el.kind !== 'node') continue;
    const aliasRoot = resolveCanonicalNodeId(doc, el.id);
    aliasRootByNodeId.set(el.id, aliasRoot);
    if (aliasRoot === el.id && !isLinkScgNode(el) && isValidSystemIdtf(el.systemIdtf)) {
      const existingCanonId = canonicalBySystemIdtf.get(el.systemIdtf);
      if (existingCanonId === undefined) {
        canonicalBySystemIdtf.set(el.systemIdtf, el.id);
      } else if (el.scAddr !== undefined) {
        // Prefer an already-bound node over an unbound node so merging never orphans/deletes a live `scAddr`.
        const existingCanon = doc.elements.get(existingCanonId);
        if (existingCanon?.kind === 'node' && existingCanon.scAddr === undefined) {
          canonicalBySystemIdtf.set(el.systemIdtf, el.id);
        }
      }
    }
  }

  const canonicalIdByElementId = new Map<string, string>();
  const aliasesByCanonicalId = new Map<string, string[]>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      const aliasRoot = aliasRootByNodeId.get(el.id) ?? el.id;
      const rootEl = doc.elements.get(aliasRoot);
      const canonId =
        rootEl?.kind === 'node' && !isLinkScgNode(rootEl) && isValidSystemIdtf(rootEl.systemIdtf)
          ? (canonicalBySystemIdtf.get(rootEl.systemIdtf) ?? aliasRoot)
          : aliasRoot;
      canonicalIdByElementId.set(el.id, canonId);
      if (canonId !== el.id) {
        let list = aliasesByCanonicalId.get(canonId);
        if (list === undefined) {
          list = [];
          aliasesByCanonicalId.set(canonId, list);
        }
        list.push(el.id);
      }
    } else if (el.kind === 'pair' || el.kind === 'contour') {
      canonicalIdByElementId.set(el.id, el.id);
    }
  }

  const busOwnerByBusId = new Map<string, string>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'bus') continue;
    const ownerEl = doc.elements.get(el.ownerId);
    if (ownerEl?.kind === 'node') {
      busOwnerByBusId.set(el.id, canonicalIdByElementId.get(ownerEl.id) ?? ownerEl.id);
    }
  }

  const resolveEndpointId = (rawId: string): string => {
    const busOwner = busOwnerByBusId.get(rawId);
    if (busOwner !== undefined) return busOwner;
    return canonicalIdByElementId.get(rawId) ?? rawId;
  };

  const resolveParentId = (parentId: string, elementId: string): string => {
    return parentId !== NO_PARENT && parentId !== elementId && contourIds.has(parentId) ? parentId : NO_PARENT;
  };

  const elements = new Map<string, SemanticElementProjection>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') continue;

    if (el.kind === 'node') {
      if (canonicalIdByElementId.get(el.id) !== el.id) continue;
      const aliases = aliasesByCanonicalId.get(el.id);
      let resolvedParentId = resolveParentId(el.parentId, el.id);
      let mergedScType = el.scType;
      let mergedScAddr = el.scAddr;
      const mergedMainIdtfs: Record<string, string> = { ...el.mainIdtfs };
      const memberContours = new Set<string>();
      if (resolvedParentId !== NO_PARENT) memberContours.add(resolvedParentId);
      if (aliases !== undefined) {
        for (const aliasId of aliases) {
          const aliasEl = doc.elements.get(aliasId);
          if (aliasEl?.kind !== 'node') continue;
          const aliasParentId = resolveParentId(aliasEl.parentId, el.id);
          if (aliasParentId === NO_PARENT) {
            resolvedParentId = NO_PARENT;
          } else {
            memberContours.add(aliasParentId);
          }
          if (mergedScAddr === undefined && aliasEl.scAddr !== undefined) {
            mergedScAddr = aliasEl.scAddr;
          }
          if (aliasEl.visualAliasOfId === undefined) {
            mergedScType = pickMoreSpecificNodeScType(mergedScType, aliasEl.scType);
          }
          for (const [lang, text] of Object.entries(aliasEl.mainIdtfs)) {
            if (text.length > 0 && (mergedMainIdtfs[lang] === undefined || mergedMainIdtfs[lang] === '')) {
              mergedMainIdtfs[lang] = text;
            }
          }
        }
      }
      elements.set(el.id, {
        id: el.id,
        kind: 'node',
        scType: mergedScType,
        systemIdtf: el.systemIdtf,
        mainIdtfs: mergedMainIdtfs,
        parentId: resolvedParentId,
        ...(memberContours.size > 0 ? { memberContourIds: [...memberContours] } : {}),
        ...(mergedScAddr !== undefined ? { scAddr: mergedScAddr } : {}),
        content: { ...el.content },
        ...(aliases !== undefined && aliases.length > 0 ? { visualAliasIds: aliases } : {}),
      });
      continue;
    }

    if (el.kind === 'contour') {
      const aliases = aliasesByCanonicalId.get(el.id);
      const resolvedParentId = resolveParentId(el.parentId, el.id);
      let mergedScAddr = el.scAddr;
      const mergedMainIdtfs: Record<string, string> = { ...el.mainIdtfs };
      const memberContours = new Set<string>();
      if (resolvedParentId !== NO_PARENT && resolvedParentId !== el.id) memberContours.add(resolvedParentId);
      if (aliases !== undefined) {
        for (const aliasId of aliases) {
          const aliasEl = doc.elements.get(aliasId);
          if (aliasEl?.kind !== 'node') continue;
          const aliasParentId = resolveParentId(aliasEl.parentId, el.id);
          if (aliasParentId !== NO_PARENT && aliasParentId !== el.id) memberContours.add(aliasParentId);
          if (mergedScAddr === undefined && aliasEl.scAddr !== undefined) mergedScAddr = aliasEl.scAddr;
          for (const [lang, text] of Object.entries(aliasEl.mainIdtfs)) {
            if (text.length > 0 && (mergedMainIdtfs[lang] === undefined || mergedMainIdtfs[lang] === '')) {
              mergedMainIdtfs[lang] = text;
            }
          }
        }
      }
      elements.set(el.id, {
        id: el.id,
        kind: 'contour',
        scType: CONTOUR_SC_TYPE,
        systemIdtf: el.systemIdtf,
        mainIdtfs: mergedMainIdtfs,
        parentId: resolvedParentId,
        ...(memberContours.size > 0 ? { memberContourIds: [...memberContours] } : {}),
        ...(mergedScAddr !== undefined ? { scAddr: mergedScAddr } : {}),
        ...(aliases !== undefined && aliases.length > 0 ? { visualAliasIds: aliases } : {}),
      });
      continue;
    }

    elements.set(el.id, {
      id: el.id,
      kind: 'pair',
      scType: el.scType,
      systemIdtf: el.systemIdtf,
      mainIdtfs: { ...el.mainIdtfs },
      parentId: resolveParentId(el.parentId, el.id),
      ...(el.scAddr !== undefined ? { scAddr: el.scAddr } : {}),
      beginId: resolveEndpointId(el.beginId),
      endId: resolveEndpointId(el.endId),
    });
  }

  return { elements, canonicalIdByElementId, busOwnerByBusId };
}

function recordEquals(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function contentEquals(a: ScgContent | undefined, b: ScgContent | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.kind === b.kind && a.mimeType === b.mimeType && a.fileName === b.fileName && a.data === b.data;
}

function effectiveMemberContourSet(el: SemanticElementProjection): Set<string> {
  const set = new Set<string>();
  if (el.parentId !== NO_PARENT) set.add(el.parentId);
  if (el.memberContourIds !== undefined) {
    for (const cid of el.memberContourIds) {
      if (cid !== NO_PARENT) set.add(cid);
    }
  }
  return set;
}

function memberContoursEqual(a: SemanticElementProjection, b: SemanticElementProjection): boolean {
  const setA = effectiveMemberContourSet(a);
  const setB = effectiveMemberContourSet(b);
  if (setA.size !== setB.size) return false;
  for (const cid of setA) {
    if (!setB.has(cid)) return false;
  }
  return true;
}

function projectionElementEquals(
  a: SemanticElementProjection,
  b: SemanticElementProjection,
  ignoreScAddr: boolean,
): boolean {
  return (
    a.kind === b.kind &&
    a.scType === b.scType &&
    a.systemIdtf === b.systemIdtf &&
    a.parentId === b.parentId &&
    (ignoreScAddr || a.scAddr === b.scAddr) &&
    a.beginId === b.beginId &&
    a.endId === b.endId &&
    memberContoursEqual(a, b) &&
    recordEquals(a.mainIdtfs, b.mainIdtfs) &&
    contentEquals(a.content, b.content)
  );
}

/**
 * Computes a deterministic `ScMemoryDelta` between two `SemanticDocumentProjection` snapshots.
 * Pure semantic diff (ignores graphical-only properties like coordinates, bends, card visibility,
 * and visual-only alias placement inside the same contours).
 */
export function computeSemanticDelta(
  previous: SemanticDocumentProjection,
  current: SemanticDocumentProjection,
  options: ComputeSemanticDeltaOptions = {},
): ScMemoryDelta {
  const ignoreScAddr = options.ignoreScAddr === true;
  const created: SemanticElementProjection[] = [];
  const updated: SemanticElementProjection[] = [];
  const deletedIds: string[] = [];

  for (const [id, nextEl] of current.elements) {
    const prevEl = previous.elements.get(id);
    if (prevEl === undefined) {
      created.push(nextEl);
    } else if (prevEl.kind !== nextEl.kind) {
      deletedIds.push(id);
      created.push(nextEl);
    } else if (!projectionElementEquals(prevEl, nextEl, ignoreScAddr)) {
      updated.push(nextEl);
    }
  }

  for (const id of previous.elements.keys()) {
    if (!current.elements.has(id)) {
      deletedIds.push(id);
    }
  }

  return { created, updated, deletedIds };
}
