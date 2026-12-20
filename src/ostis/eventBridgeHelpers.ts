/*
 * Pure batch-classification and delta-reconciliation helpers for `EventBridge` (`src/ostis/`).
 * Subscription planning lives in `eventBridgeWatches.ts` to keep every module cleanly <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { NO_PARENT } from '../core/document.ts';
import {
  computeSemanticDelta,
  type ScAddr,
  type ScMemoryDelta,
  type SemanticDocumentProjection,
  type SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import { CONTOUR_SC_TYPE, ScType } from '../core/types.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { ObservedScEvent } from './echoSuppressor.ts';
import type { ActiveEventSubscription, WatchTargetRole } from './eventBridgeWatches.ts';
import { SC_EVENT_TYPE } from './types.ts';

export {
  buildDesiredWatches,
  watchSubscriptionKey,
  type ActiveEventSubscription,
  type DesiredWatchSpec,
  type WatchTargetRole,
} from './eventBridgeWatches.ts';

/** Single chronologically observed outgoing-arc add/remove on a watched workspace, structure, or contour. */
export interface ObservedStructureArcOp {
  readonly kind: 'add' | 'remove';
  readonly role: 'workspace' | 'watched_structure' | 'contour';
  readonly structureAddr: ScAddr;
  readonly connectorAddr: ScAddr;
  readonly memberAddr: ScAddr;
}

/** Aggregated batch of non-echo `ObservedScEvent`s ready for batched liveness + hydration. */
export interface ClassifiedEventBatch {
  readonly structureArcOps: ObservedStructureArcOp[];
  readonly elementConnectorAdds: Array<{
    readonly subscribedAddr: ScAddr;
    readonly connectorAddr: ScAddr;
    readonly otherAddr: ScAddr;
  }>;
  readonly addedWorkspaceMembers: Map<ScAddr, ScAddr>;
  readonly removedWorkspaceMembers: Map<ScAddr, ScAddr>;
  readonly addedWatchedStructureMembers: Map<ScAddr, Map<ScAddr, ScAddr>>;
  readonly removedWatchedStructureMembers: Map<ScAddr, Set<ScAddr>>;
  readonly addedContourMembers: Map<ScAddr, Map<ScAddr, ScAddr>>;
  readonly removedContourMembers: Map<ScAddr, Set<ScAddr>>;
  readonly erasedAddrs: Set<ScAddr>;
  readonly erasedWatchedStructureAddrs: Set<ScAddr>;
  readonly directlyChangedAddrs: Set<ScAddr>;
  readonly generatedAddrs: Set<ScAddr>;
}

/** Classifies a drained batch of non-echo `ObservedScEvent`s by role and semantic intent. */
export function classifyEventBatch(
  events: readonly ObservedScEvent[],
  getSubscription: (eventId: number) => ActiveEventSubscription | undefined,
): ClassifiedEventBatch {
  const structureArcOps: ObservedStructureArcOp[] = [];
  const elementConnectorAdds: Array<{
    readonly subscribedAddr: ScAddr;
    readonly connectorAddr: ScAddr;
    readonly otherAddr: ScAddr;
  }> = [];
  const addedWorkspaceMembers = new Map<ScAddr, ScAddr>();
  const removedWorkspaceMembers = new Map<ScAddr, ScAddr>();
  const addedWatchedStructureMembers = new Map<ScAddr, Map<ScAddr, ScAddr>>();
  const removedWatchedStructureMembers = new Map<ScAddr, Set<ScAddr>>();
  const addedContourMembers = new Map<ScAddr, Map<ScAddr, ScAddr>>();
  const removedContourMembers = new Map<ScAddr, Set<ScAddr>>();
  const erasedAddrs = new Set<ScAddr>();
  const erasedWatchedStructureAddrs = new Set<ScAddr>();
  const directlyChangedAddrs = new Set<ScAddr>();
  const generatedAddrs = new Set<ScAddr>();

  for (const evt of events) {
    const sub = getSubscription(evt.eventId);
    const role: WatchTargetRole = sub?.role ?? 'element';

    if (evt.eventType === SC_EVENT_TYPE.BeforeEraseElement) {
      if (evt.subscribedAddr > 0) {
        erasedAddrs.add(evt.subscribedAddr);
        if (role === 'workspace' || role === 'watched_structure') {
          erasedWatchedStructureAddrs.add(evt.subscribedAddr);
        }
      }
      if (sub !== undefined && sub.ownerAddrs.size > 0) {
        for (const ownerAddr of sub.ownerAddrs) {
          if (ownerAddr > 0) directlyChangedAddrs.add(ownerAddr);
        }
      }
      continue;
    }

    if (evt.eventType === SC_EVENT_TYPE.BeforeChangeLinkContent) {
      if (evt.subscribedAddr > 0) {
        if (role === 'link') {
          directlyChangedAddrs.add(evt.subscribedAddr);
        }
        if (sub !== undefined && sub.ownerAddrs.size > 0) {
          for (const ownerAddr of sub.ownerAddrs) {
            if (ownerAddr > 0) directlyChangedAddrs.add(ownerAddr);
          }
        } else if (role !== 'link') {
          directlyChangedAddrs.add(evt.subscribedAddr);
        }
      }
      continue;
    }

    const isStructureRole = role === 'workspace' || role === 'watched_structure' || role === 'contour';
    if (evt.eventType === SC_EVENT_TYPE.AfterGenerateOutgoingArc && isStructureRole) {
      if (evt.otherAddr > 0 && evt.connectorAddr > 0) {
        structureArcOps.push({
          kind: 'add',
          role,
          structureAddr: evt.subscribedAddr,
          connectorAddr: evt.connectorAddr,
          memberAddr: evt.otherAddr,
        });
      }
      continue;
    }

    if (evt.eventType === SC_EVENT_TYPE.BeforeEraseOutgoingArc && isStructureRole) {
      if (evt.otherAddr > 0 && evt.connectorAddr > 0) {
        structureArcOps.push({
          kind: 'remove',
          role,
          structureAddr: evt.subscribedAddr,
          connectorAddr: evt.connectorAddr,
          memberAddr: evt.otherAddr,
        });
      }
      continue;
    }

    if (
      evt.eventType === SC_EVENT_TYPE.AfterGenerateConnector ||
      evt.eventType === SC_EVENT_TYPE.AfterGenerateOutgoingArc ||
      evt.eventType === SC_EVENT_TYPE.AfterGenerateIncomingArc ||
      evt.eventType === SC_EVENT_TYPE.AfterGenerateEdge
    ) {
      if (evt.connectorAddr > 0 || evt.otherAddr > 0) {
        elementConnectorAdds.push({
          subscribedAddr: evt.subscribedAddr,
          connectorAddr: evt.connectorAddr,
          otherAddr: evt.otherAddr,
        });
      }
      continue;
    }

    if (
      evt.eventType === SC_EVENT_TYPE.BeforeEraseConnector ||
      evt.eventType === SC_EVENT_TYPE.BeforeEraseOutgoingArc ||
      evt.eventType === SC_EVENT_TYPE.BeforeEraseIncomingArc ||
      evt.eventType === SC_EVENT_TYPE.BeforeEraseEdge
    ) {
      if (evt.connectorAddr > 0) erasedAddrs.add(evt.connectorAddr);
    }
  }

  return {
    structureArcOps,
    elementConnectorAdds,
    addedWorkspaceMembers,
    removedWorkspaceMembers,
    addedWatchedStructureMembers,
    removedWatchedStructureMembers,
    addedContourMembers,
    removedContourMembers,
    erasedAddrs,
    erasedWatchedStructureAddrs,
    directlyChangedAddrs,
    generatedAddrs,
  };
}

function buildSingleElementProjectionMap(el: SemanticElementProjection): SemanticDocumentProjection {
  return {
    elements: new Map([[el.id, el]]),
    canonicalIdByElementId: new Map([[el.id, el.id]]),
    busOwnerByBusId: new Map(),
  };
}

/**
 * Reconciles a hydrated `GraphPuller.hydrateAddrs` projection with tracked canvas elements,
 * contour/workspace membership arcs, and confirmed deletions to emit a minimal, contour-safe `ScMemoryDelta`.
 */
export function reconcileHydratedEventDelta(options: {
  readonly hydratedProjection: SemanticDocumentProjection | null;
  readonly classified: ClassifiedEventBatch;
  readonly deletedIds: ReadonlySet<string>;
  readonly recycledAddrs?: ReadonlySet<ScAddr>;
  readonly workspaceAddr: ScAddr | null;
  readonly workspaceIdtf: string;
  readonly existingIdByAddr: ReadonlyMap<ScAddr, string>;
  readonly trackedElementsById: ReadonlyMap<string, SemanticElementProjection>;
  readonly ledger: AuxAddrLedger;
}): ScMemoryDelta {
  const {
    hydratedProjection,
    classified,
    deletedIds,
    recycledAddrs,
    workspaceAddr,
    workspaceIdtf,
    existingIdByAddr,
    trackedElementsById,
    ledger,
  } = options;

  const created: SemanticElementProjection[] = [];
  const updated: SemanticElementProjection[] = [];
  const outputDeletedIds = new Set<string>(deletedIds);
  const promotedContourIds = new Set<string>();

  // Track structures receiving at least one live child in this batch (for C1 empty-structure promotion).
  const structuresWithAddedChild = new Set<ScAddr>();
  for (const contours of classified.addedContourMembers.values()) {
    for (const contourAddr of contours.keys()) structuresWithAddedChild.add(contourAddr);
  }

  if (hydratedProjection !== null) {
    const idByAddrInBatch = new Map<ScAddr, string>(existingIdByAddr);
    const assignedParentById = new Map<string, string>();
    for (const el of hydratedProjection.elements.values()) {
      if (el.scAddr !== undefined && el.scAddr > 0) {
        idByAddrInBatch.set(el.scAddr, el.id);
      }
    }

    for (const rawEl of hydratedProjection.elements.values()) {
      const addr = rawEl.scAddr;
      if (addr === undefined || addr <= 0) continue;
      const isRecycled = recycledAddrs?.has(addr) === true;
      if (!isRecycled && deletedIds.has(rawEl.id)) continue;

      // Record newly observed workspace & contour membership arcs in the ledger.
      const wsArc = classified.addedWorkspaceMembers.get(addr);
      if (wsArc !== undefined && wsArc > 0 && workspaceAddr !== null && workspaceAddr > 0 && workspaceIdtf.length > 0) {
        ledger.setWorkspaceMembershipArc(workspaceIdtf, rawEl.id, {
          arcAddr: wsArc,
          contourAddr: workspaceAddr,
          memberAddr: addr,
        });
      }

      const addedContours = classified.addedContourMembers.get(addr);
      if (addedContours !== undefined) {
        for (const [contourAddr, arcAddr] of addedContours) {
          const contourId = idByAddrInBatch.get(contourAddr);
          if (contourId !== undefined && contourId !== rawEl.id && arcAddr > 0) {
            ledger.setContourMembershipArc(contourId, rawEl.id, {
              arcAddr,
              contourAddr,
              memberAddr: addr,
            });
          }
        }
      }

      // Compute effective contour membership preserving tracked contour arcs from `ledger`.
      const effectiveContours = new Set<string>(ledger.getContourMembershipsForMember(rawEl.id).keys());
      if (rawEl.parentId !== NO_PARENT && rawEl.parentId !== rawEl.id) {
        effectiveContours.add(rawEl.parentId);
      }
      if (rawEl.memberContourIds !== undefined) {
        for (const cid of rawEl.memberContourIds) {
          if (cid !== NO_PARENT && cid !== rawEl.id) effectiveContours.add(cid);
        }
      }

      const sortedContours = [...effectiveContours].sort();
      const prevEl = isRecycled ? undefined : trackedElementsById.get(rawEl.id);
      const isExisting = !isRecycled && existingIdByAddr.has(addr);

      const isPromotedContour =
        isExisting &&
        prevEl?.kind === 'node' &&
        ScType.from(prevEl.scType).isStructure() &&
        ScType.from(prevEl.scType).isConst() &&
        (rawEl.kind === 'contour' || structuresWithAddedChild.has(addr));
      const isContourEl = rawEl.kind === 'contour' || prevEl?.kind === 'contour' || isPromotedContour;

      // M7: Nested contour membership takes visual precedence over root `workspace` membership
      // (`parentId` enters the canonical first contour while all contours stay in `memberContourIds`).
      const pickSafeParent = (preferred: string | undefined): string => {
        if (preferred !== undefined && preferred !== NO_PARENT && effectiveContours.has(preferred)) {
          if (!isContourEl || !wouldCreateParentCycle(rawEl.id, preferred, trackedElementsById, assignedParentById)) {
            return preferred;
          }
        }
        for (const cid of sortedContours) {
          if (!isContourEl || !wouldCreateParentCycle(rawEl.id, cid, trackedElementsById, assignedParentById)) {
            return cid;
          }
        }
        return NO_PARENT;
      };
      const parentId = pickSafeParent(prevEl?.parentId);
      assignedParentById.set(rawEl.id, parentId);

      let mergedEl: SemanticElementProjection;
      if (
        isPromotedContour ||
        (prevEl?.kind === 'contour' &&
          rawEl.kind === 'node' &&
          ScType.from(rawEl.scType).isStructure() &&
          ScType.from(rawEl.scType).isConst())
      ) {
        mergedEl = {
          id: rawEl.id,
          kind: 'contour',
          scType: CONTOUR_SC_TYPE,
          systemIdtf: rawEl.systemIdtf,
          mainIdtfs: rawEl.mainIdtfs,
          parentId,
          ...(sortedContours.length > 0 ? { memberContourIds: sortedContours } : {}),
          scAddr: addr,
        };
      } else {
        const { memberContourIds: _prevContours, ...baseRaw } = rawEl;
        void _prevContours;
        mergedEl = {
          ...baseRaw,
          parentId,
          ...(sortedContours.length > 0 ? { memberContourIds: sortedContours } : {}),
        };
      }

      if (isPromotedContour) {
        // C1: Emit atomic kind-flip (`deletedIds` + `created`) so `EditorController` replaces `node` with `contour`.
        outputDeletedIds.add(mergedEl.id);
        promotedContourIds.add(mergedEl.id);
        created.push(mergedEl);
      } else if (!isExisting) {
        created.push(mergedEl);
      } else if (shouldEmitUpdated(mergedEl, prevEl, classified, addr)) {
        updated.push(mergedEl);
      }
    }
  }

  // C1: When a `node` is promoted to `contour` via pre-delete + recreate, re-emit any surviving incident pairs
  // (and pairs-on-pairs) in `created` so `externalDeltaPlanner` re-attaches them instead of cascade-deleting them.
  if (promotedContourIds.size > 0) {
    const createdById = new Set<string>(created.map((el) => el.id));
    const updatedById = new Map<string, SemanticElementProjection>(updated.map((el) => [el.id, el]));
    const affectedIds = new Set<string>(promotedContourIds);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [id, tracked] of trackedElementsById) {
        if (affectedIds.has(id) || deletedIds.has(id)) continue;
        const candidate = updatedById.get(id) ?? tracked;
        if (
          candidate.kind === 'pair' &&
          ((candidate.beginId !== undefined && affectedIds.has(candidate.beginId)) ||
            (candidate.endId !== undefined && affectedIds.has(candidate.endId)))
        ) {
          affectedIds.add(id);
          expanded = true;
          if (!createdById.has(id)) {
            createdById.add(id);
            created.push(candidate);
          }
          updatedById.delete(id);
        }
      }
    }
    if (updatedById.size !== updated.length) {
      updated.length = 0;
      for (const el of updatedById.values()) updated.push(el);
    }
  }

  // Detach surviving children of live-deleted contours even when `sc-machine` drops the contour's
  // subscriptions on `BeforeEraseElement` before cascading `BeforeEraseOutgoingArc`, keeping
  // multi-contour children promoted to their remaining contour and preventing dangling `parentId`s.
  const actuallyDeletedContours = new Set<string>();
  for (const id of outputDeletedIds) {
    if (!promotedContourIds.has(id) && trackedElementsById.get(id)?.kind === 'contour') {
      actuallyDeletedContours.add(id);
    }
  }
  if (actuallyDeletedContours.size > 0) {
    const emittedIds = new Set<string>([...created.map((e) => e.id), ...updated.map((e) => e.id)]);
    for (const [id, el] of trackedElementsById) {
      if (outputDeletedIds.has(id) || emittedIds.has(id)) continue;
      const parentDeleted = el.parentId !== NO_PARENT && actuallyDeletedContours.has(el.parentId);
      const hasDeletedMember = el.memberContourIds?.some((cid) => actuallyDeletedContours.has(cid)) === true;
      if (!parentDeleted && !hasDeletedMember) continue;
      const nextContours = el.memberContourIds?.filter((cid) => !actuallyDeletedContours.has(cid));
      const nextParentId = parentDeleted
        ? nextContours !== undefined && nextContours.length > 0
          ? nextContours[0]!
          : NO_PARENT
        : el.parentId;
      const { memberContourIds: _dropped, ...rest } = el;
      void _dropped;
      updated.push({
        ...rest,
        parentId: nextParentId,
        ...(nextContours !== undefined && nextContours.length > 0 ? { memberContourIds: nextContours } : {}),
      });
    }
  }

  return {
    created,
    updated,
    deletedIds: [...outputDeletedIds],
  };
}

function wouldCreateParentCycle(
  elementId: string,
  candidateParentId: string,
  trackedElementsById: ReadonlyMap<string, SemanticElementProjection>,
  assignedParentById: ReadonlyMap<string, string>,
): boolean {
  let cur: string | undefined = candidateParentId;
  const visited = new Set<string>([elementId]);
  while (cur !== undefined && cur !== NO_PARENT) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = assignedParentById.get(cur) ?? trackedElementsById.get(cur)?.parentId;
  }
  return false;
}

function shouldEmitUpdated(
  nextEl: SemanticElementProjection,
  prevEl: SemanticElementProjection | undefined,
  classified: ClassifiedEventBatch,
  addr: ScAddr,
): boolean {
  if (prevEl !== undefined) {
    const diff = computeSemanticDelta(
      buildSingleElementProjectionMap(prevEl),
      buildSingleElementProjectionMap(nextEl),
      { ignoreScAddr: true },
    );
    return diff.created.length > 0 || diff.updated.length > 0 || diff.deletedIds.length > 0;
  }
  return (
    classified.directlyChangedAddrs.has(addr) ||
    (classified.addedContourMembers.get(addr)?.size ?? 0) > 0 ||
    (classified.removedContourMembers.get(addr)?.size ?? 0) > 0
  );
}

/** True when `connectorAddr` is already recorded as a shared `nrel_main_idtf` arc for `ownerAddr` (M3). */
export function isSharedMainIdtfArc(
  ledger: AuxAddrLedger,
  existingIdByAddr: ReadonlyMap<ScAddr, string>,
  ownerAddr: ScAddr,
  connectorAddr: ScAddr,
): boolean {
  const ownerId = existingIdByAddr.get(ownerAddr);
  if (ownerId === undefined) return false;
  for (const rec of ledger.getSharedMainIdtfRecordsForElement(ownerId).values()) {
    if (rec.commonArcAddr === connectorAddr || rec.nrelArcAddr === connectorAddr) return true;
  }
  return false;
}

/** Merges secondary deferred hydration elements into a primary hydrated projection without overwriting primaries. */
export function mergeHydratedProjections(
  primary: SemanticDocumentProjection | null,
  extra: SemanticDocumentProjection,
): SemanticDocumentProjection {
  if (primary === null) return extra;
  const elements = new Map(primary.elements);
  const canonicalIdByElementId = new Map(primary.canonicalIdByElementId);
  for (const [id, el] of extra.elements) {
    if (!elements.has(id)) {
      elements.set(id, el);
      canonicalIdByElementId.set(id, id);
    }
  }
  return { elements, canonicalIdByElementId, busOwnerByBusId: primary.busOwnerByBusId };
}
