/*
 * Pure semantic projection boundary for Phase 2 (`src/ostis/` / sc-memory WebSocket bridge).
 * Headless ES2023 types and projection helpers without any DOM, WebSocket, or `ts-sc-client` dependency:
 * - Collapses visual aliases (`visualAliasOfId`) onto canonical semantic nodes.
 * - Eliminates purely graphical `ScgBus` trunks, resolving endpoints to their owner node.
 * - Projects contours using `CONTOUR_SC_TYPE` (`ConstNodeStructure`) and strictly honors true `scType`.
 */

import { NO_PARENT } from './document.ts';
import type { ScgContent, ScgDocument } from './model.ts';
import { CONTOUR_SC_TYPE } from './types.ts';

/** Numeric address of an sc-element in `sc-memory`. */
export type ScAddr = number;

/** Connection lifecycle state of a live Stage 2 `sc-server` bridge. */
export type ScConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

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

/** Summary returned by `ScMemorySyncPort` after pushing a projection or applying a delta. */
export interface ScMemorySyncReport {
  readonly syncedCount: number;
  readonly assignedAddrs: ReadonlyMap<string, ScAddr>;
  readonly warnings: readonly string[];
}

/** Incoming change callback invoked by a live `sc-memory` bridge when remote `ScEvent`s occur. */
export type ScMemoryDeltaListener = (delta: ScMemoryDelta) => void;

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
  connect(endpointUrl: string): Promise<void>;
  disconnect(): Promise<void>;
  pushProjection(projection: SemanticDocumentProjection): Promise<ScMemorySyncReport>;
  applyDelta(delta: ScMemoryDelta): Promise<ScMemorySyncReport>;
  /** Optional live subscription hook for Stage 2 incoming `ScEvent` deltas. */
  subscribeDelta?(listener: ScMemoryDeltaListener): () => void;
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

/**
 * Projects a graphical `ScgDocument` into clean OSTIS 0.10 semantics ready for `sc-memory` sync:
 * excludes `ScgBus`, merges `visualAliasOfId` clones, resolves `parentId` to valid contours,
 * assigns `CONTOUR_SC_TYPE` to contours, and strictly strips heuristic `inferredScType`.
 */
export function projectDocumentSemantics(doc: ScgDocument): SemanticDocumentProjection {
  const contourIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour') contourIds.add(el.id);
  }

  const canonicalIdByElementId = new Map<string, string>();
  const aliasesByCanonicalId = new Map<string, string[]>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      const canonId = resolveCanonicalNodeId(doc, el.id);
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

  const resolveParentId = (parentId: string): string => {
    return parentId !== NO_PARENT && contourIds.has(parentId) ? parentId : NO_PARENT;
  };

  const elements = new Map<string, SemanticElementProjection>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') continue;

    if (el.kind === 'node') {
      if (canonicalIdByElementId.get(el.id) !== el.id) continue;
      const aliases = aliasesByCanonicalId.get(el.id);
      elements.set(el.id, {
        id: el.id,
        kind: 'node',
        scType: el.scType,
        systemIdtf: el.systemIdtf,
        mainIdtfs: { ...el.mainIdtfs },
        parentId: resolveParentId(el.parentId),
        ...(el.scAddr !== undefined ? { scAddr: el.scAddr } : {}),
        content: { ...el.content },
        ...(aliases !== undefined && aliases.length > 0 ? { visualAliasIds: aliases } : {}),
      });
      continue;
    }

    if (el.kind === 'contour') {
      elements.set(el.id, {
        id: el.id,
        kind: 'contour',
        scType: CONTOUR_SC_TYPE,
        systemIdtf: el.systemIdtf,
        mainIdtfs: { ...el.mainIdtfs },
        parentId: resolveParentId(el.parentId),
        ...(el.scAddr !== undefined ? { scAddr: el.scAddr } : {}),
      });
      continue;
    }

    elements.set(el.id, {
      id: el.id,
      kind: 'pair',
      scType: el.scType,
      systemIdtf: el.systemIdtf,
      mainIdtfs: { ...el.mainIdtfs },
      parentId: resolveParentId(el.parentId),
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
  return (
    a.kind === b.kind &&
    a.mimeType === b.mimeType &&
    a.fileName === b.fileName &&
    a.visible === b.visible &&
    a.data === b.data
  );
}

function projectionElementEquals(a: SemanticElementProjection, b: SemanticElementProjection): boolean {
  return (
    a.kind === b.kind &&
    a.scType === b.scType &&
    a.systemIdtf === b.systemIdtf &&
    a.parentId === b.parentId &&
    a.scAddr === b.scAddr &&
    a.beginId === b.beginId &&
    a.endId === b.endId &&
    recordEquals(a.mainIdtfs, b.mainIdtfs) &&
    contentEquals(a.content, b.content)
  );
}

/**
 * Computes a deterministic `ScMemoryDelta` between two `SemanticDocumentProjection` snapshots.
 * Pure semantic diff (ignores graphical-only properties like coordinates, bends, and visual aliases).
 */
export function computeSemanticDelta(
  previous: SemanticDocumentProjection,
  current: SemanticDocumentProjection,
): ScMemoryDelta {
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
    } else if (!projectionElementEquals(prevEl, nextEl)) {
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
