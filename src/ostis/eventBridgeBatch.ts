/*
 * Batched liveness verification, ledger cleanup, and `GraphPuller.hydrateAddrs` orchestration
 * extracted from `eventBridge.ts` to keep every module cleanly <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, ScMemoryDelta } from '../core/ostisBoundary.ts';
import type { ScType } from '../core/scType.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { ObservedScEvent } from './echoSuppressor.ts';
import {
  classifyEventBatch,
  isSharedMainIdtfArc,
  mergeHydratedProjections,
  reconcileHydratedEventDelta,
  type ClassifiedEventBatch,
} from './eventBridgeHelpers.ts';
import {
  isActiveWatchedStructureOp,
  recordWatchedStructureArc,
  removeWatchedStructureArc,
  type ActiveEventSubscription,
  type EventBridgeTrackedContext,
  type ScEventHydrationPort,
  type WatchedStructureArcMap,
} from './eventBridgeWatches.ts';
import type { ScRpcCallOptions } from './types.ts';

function isStructureMembershipArcType(scType: ScType | undefined): boolean {
  return scType !== undefined && scType.isMembershipArc() && scType.isConst() && scType.isPerm() && scType.isPos();
}

interface DeferredAuxConnectorCandidate {
  readonly subscribedAddr: ScAddr;
  readonly connectorAddr: ScAddr;
  readonly otherAddr: ScAddr;
}

function resolveObservedStructureAndConnectorOps(
  classified: ClassifiedEventBatch,
  liveTypeByAddr: ReadonlyMap<ScAddr, ScType>,
  ctx: EventBridgeTrackedContext,
  ledger: AuxAddrLedger,
  watchedStructureArcs: WatchedStructureArcMap,
): DeferredAuxConnectorCandidate[] {
  for (const op of classified.structureArcOps) {
    if (!isActiveWatchedStructureOp(op.role, op.structureAddr, ctx)) continue;
    if (op.kind === 'add') {
      const arcType = liveTypeByAddr.get(op.connectorAddr);
      if (isStructureMembershipArcType(arcType)) {
        if (op.role === 'workspace') {
          classified.removedWorkspaceMembers.delete(op.memberAddr);
          classified.addedWorkspaceMembers.set(op.memberAddr, op.connectorAddr);
        } else if (op.role === 'watched_structure') {
          const prevRemoved = classified.removedWatchedStructureMembers.get(op.memberAddr);
          if (prevRemoved !== undefined) {
            prevRemoved.delete(op.structureAddr);
            if (prevRemoved.size === 0) classified.removedWatchedStructureMembers.delete(op.memberAddr);
          }
          let structs = classified.addedWatchedStructureMembers.get(op.memberAddr);
          if (structs === undefined) {
            structs = new Map<ScAddr, ScAddr>();
            classified.addedWatchedStructureMembers.set(op.memberAddr, structs);
          }
          structs.set(op.structureAddr, op.connectorAddr);
        } else {
          const prevRemoved = classified.removedContourMembers.get(op.memberAddr);
          if (prevRemoved !== undefined) {
            prevRemoved.delete(op.structureAddr);
            if (prevRemoved.size === 0) classified.removedContourMembers.delete(op.memberAddr);
          }
          let contours = classified.addedContourMembers.get(op.memberAddr);
          if (contours === undefined) {
            contours = new Map<ScAddr, ScAddr>();
            classified.addedContourMembers.set(op.memberAddr, contours);
          }
          contours.set(op.structureAddr, op.connectorAddr);
        }
      } else if (op.role === 'contour' && arcType !== undefined && arcType.isCommonArc()) {
        // Non-membership CommonArc on a contour (e.g. `nrel_main_idtf` / `nrel_system_identifier`) refreshes labels.
        classified.directlyChangedAddrs.add(op.structureAddr);
      }
      continue;
    }

    // `op.kind === 'remove'`
    if (op.role === 'workspace') {
      if (classified.addedWorkspaceMembers.get(op.memberAddr) === op.connectorAddr) {
        classified.addedWorkspaceMembers.delete(op.memberAddr);
        continue;
      }
      const memberId = ctx.existingIdByAddr.get(op.memberAddr);
      // M4: Require an exact ledger workspace-membership arc match so non-membership `workspace => node` arcs never delete elements.
      if (memberId !== undefined && ctx.workspaceIdtf.length > 0) {
        const rec = ledger.getWorkspaceMembershipArc(ctx.workspaceIdtf, memberId);
        if (rec !== undefined && rec.arcAddr === op.connectorAddr) {
          classified.removedWorkspaceMembers.set(op.memberAddr, op.connectorAddr);
        }
      }
      continue;
    }

    if (op.role === 'watched_structure') {
      const addedStructs = classified.addedWatchedStructureMembers.get(op.memberAddr);
      if (addedStructs?.get(op.structureAddr) === op.connectorAddr) {
        addedStructs.delete(op.structureAddr);
        if (addedStructs.size === 0) classified.addedWatchedStructureMembers.delete(op.memberAddr);
        continue;
      }
      // M2/M4 parity: require an exact recorded watched-structure membership arc match so non-membership
      // `watchedStruct => member` CommonArcs never falsely delete elements from the canvas.
      const knownArc = watchedStructureArcs.get(op.memberAddr)?.get(op.structureAddr);
      if (ctx.existingIdByAddr.has(op.memberAddr) && knownArc !== undefined && knownArc === op.connectorAddr) {
        let removed = classified.removedWatchedStructureMembers.get(op.memberAddr);
        if (removed === undefined) {
          removed = new Set<ScAddr>();
          classified.removedWatchedStructureMembers.set(op.memberAddr, removed);
        }
        removed.add(op.structureAddr);
      }
      continue;
    }

    const addedContours = classified.addedContourMembers.get(op.memberAddr);
    if (addedContours?.get(op.structureAddr) === op.connectorAddr) {
      addedContours.delete(op.structureAddr);
      if (addedContours.size === 0) classified.addedContourMembers.delete(op.memberAddr);
      continue;
    }

    const contourId = ctx.existingIdByAddr.get(op.structureAddr);
    const memberId = ctx.existingIdByAddr.get(op.memberAddr);
    if (contourId !== undefined && memberId !== undefined) {
      const rec = ledger.getContourMembershipArc(contourId, memberId);
      const prevEl = ctx.trackedElementsById.get(memberId);
      const isTrackedMember =
        rec !== undefined
          ? rec.arcAddr === op.connectorAddr
          : prevEl?.parentId === contourId || prevEl?.memberContourIds?.includes(contourId) === true;
      if (isTrackedMember) {
        let removed = classified.removedContourMembers.get(op.memberAddr);
        if (removed === undefined) {
          removed = new Set<ScAddr>();
          classified.removedContourMembers.set(op.memberAddr, removed);
        }
        removed.add(op.structureAddr);
      }
    } else if (contourId !== undefined && ledger.isAuxAddr(op.connectorAddr)) {
      classified.directlyChangedAddrs.add(op.structureAddr);
    }
  }

  const membershipArcAddrs = new Set<ScAddr>();
  for (const [memberAddr, arcAddr] of classified.addedWorkspaceMembers) {
    classified.generatedAddrs.add(memberAddr);
    membershipArcAddrs.add(arcAddr);
  }
  for (const [memberAddr, structs] of classified.addedWatchedStructureMembers) {
    if (structs.size === 0) continue;
    classified.generatedAddrs.add(memberAddr);
    for (const arcAddr of structs.values()) membershipArcAddrs.add(arcAddr);
  }
  for (const [memberAddr, contours] of classified.addedContourMembers) {
    if (contours.size === 0) continue;
    classified.generatedAddrs.add(memberAddr);
    classified.directlyChangedAddrs.add(memberAddr);
    for (const arcAddr of contours.values()) membershipArcAddrs.add(arcAddr);
  }

  const deferredAuxCandidates: DeferredAuxConnectorCandidate[] = [];
  for (const add of classified.elementConnectorAdds) {
    if (
      add.otherAddr === ctx.workspaceAddr ||
      membershipArcAddrs.has(add.connectorAddr) ||
      ledger.isAuxAddr(add.connectorAddr)
    ) {
      continue;
    }
    const connType = liveTypeByAddr.get(add.connectorAddr);
    const otherType = liveTypeByAddr.get(add.otherAddr);
    // M3: ConstCommonArc -> sc-link may be an auxiliary `nrel_main_idtf` / `nrel_system_identifier` relation.
    // Rehydrate the owner first with folding; only fall back to raw connector+link hydration if NOT folded into ledger.
    if (
      connType !== undefined &&
      connType.isCommonArc() &&
      connType.isConst() &&
      otherType !== undefined &&
      otherType.isLink() &&
      add.subscribedAddr > 0
    ) {
      classified.directlyChangedAddrs.add(add.subscribedAddr);
      deferredAuxCandidates.push({
        subscribedAddr: add.subscribedAddr,
        connectorAddr: add.connectorAddr,
        otherAddr: add.otherAddr,
      });
      continue;
    }
    if (add.connectorAddr > 0) classified.generatedAddrs.add(add.connectorAddr);
    if (add.otherAddr > 0 && add.otherAddr !== ctx.workspaceAddr && !ledger.isAuxAddr(add.otherAddr)) {
      classified.generatedAddrs.add(add.otherAddr);
    }
  }
  return deferredAuxCandidates;
}

/**
 * Processes one drained batch of non-echo `ObservedScEvent`s:
 * 1. Verifies element liveness in ONE `checkElements` batch.
 * 2. Applies authoritative `BeforeEraseElement` and structure-detach cleanup to `ledger`.
 * 3. Hydrates live created/changed elements via `puller.hydrateAddrs`.
 * 4. Reconciles contour memberships and emits a minimal `ScMemoryDelta` (or `null` if stale/empty).
 */
export async function hydrateObservedEventBatch(params: {
  readonly batch: readonly ObservedScEvent[];
  readonly getSubscription: (eventId: number) => ActiveEventSubscription | undefined;
  readonly getTrackedContext: () => EventBridgeTrackedContext;
  readonly checkElements: (addrs: readonly ScAddr[], options?: ScRpcCallOptions) => Promise<ScType[]>;
  readonly puller: ScEventHydrationPort;
  readonly ledger: AuxAddrLedger;
  readonly isStale: () => boolean;
  readonly watchedStructureArcs?: WatchedStructureArcMap;
  readonly onErasedAddrs?: (erasedAddrs: readonly ScAddr[]) => void;
  readonly onWatchedStructureErased?: (erasedStructureAddrs: readonly ScAddr[]) => void;
}): Promise<ScMemoryDelta | null> {
  const {
    batch,
    getSubscription,
    getTrackedContext,
    checkElements,
    puller,
    ledger,
    isStale,
    onErasedAddrs,
    onWatchedStructureErased,
  } = params;
  const watchedStructureArcs: WatchedStructureArcMap = params.watchedStructureArcs ?? new Map();
  const classified = classifyEventBatch(batch, getSubscription);

  const candidateCheckSet = new Set<ScAddr>();
  for (const op of classified.structureArcOps) {
    if (op.kind === 'add') candidateCheckSet.add(op.connectorAddr);
    candidateCheckSet.add(op.memberAddr);
    candidateCheckSet.add(op.structureAddr);
  }
  for (const add of classified.elementConnectorAdds) {
    if (add.subscribedAddr > 0) candidateCheckSet.add(add.subscribedAddr);
    if (add.connectorAddr > 0) candidateCheckSet.add(add.connectorAddr);
    if (add.otherAddr > 0) candidateCheckSet.add(add.otherAddr);
  }
  for (const a of classified.erasedAddrs) candidateCheckSet.add(a);
  for (const a of classified.generatedAddrs) candidateCheckSet.add(a);
  for (const a of classified.directlyChangedAddrs) candidateCheckSet.add(a);

  const candidateCheckList = [...candidateCheckSet].filter((a) => a > 0);
  const liveTypeByAddr = new Map<ScAddr, ScType>();
  if (candidateCheckList.length > 0) {
    const types = await checkElements(candidateCheckList);
    if (isStale()) return null;
    for (let i = 0; i < candidateCheckList.length; i++) {
      liveTypeByAddr.set(candidateCheckList[i]!, types[i]!);
    }
  }

  const ctx = getTrackedContext();
  const deferredAuxCandidates = resolveObservedStructureAndConnectorOps(
    classified,
    liveTypeByAddr,
    ctx,
    ledger,
    watchedStructureArcs,
  );
  for (const [memberAddr, structs] of classified.addedWatchedStructureMembers) {
    for (const [structAddr, arcAddr] of structs) {
      recordWatchedStructureArc(watchedStructureArcs, structAddr, memberAddr, arcAddr);
    }
  }

  // Retire local subscription records for any element that received `BeforeEraseElement`:
  // `sc-machine` unregisters subscriptions on erased elements, so recycled `ScAddr`s MUST be re-subscribed!
  if (onErasedAddrs !== undefined && classified.erasedAddrs.size > 0) {
    onErasedAddrs([...classified.erasedAddrs]);
  }

  // C8 + M10: Notify engine whenever the active workspace or an extra watched structure itself was erased
  // (must fire even when the resulting canvas delta is empty!).
  if (onWatchedStructureErased !== undefined) {
    const erasedStructures: ScAddr[] = [];
    for (const addr of classified.erasedAddrs) {
      if (addr === ctx.workspaceAddr || classified.erasedWatchedStructureAddrs.has(addr)) {
        erasedStructures.push(addr);
      }
    }
    if (erasedStructures.length > 0) {
      onWatchedStructureErased(erasedStructures);
    }
  }

  const deletedIds = new Set<string>();
  const deadAddrs: ScAddr[] = [];
  const recycledLiveAddrs = new Set<ScAddr>();

  const markDeadAddr = (addr: ScAddr): void => {
    deadAddrs.push(addr);
    watchedStructureArcs.delete(addr);
    const localId = ctx.existingIdByAddr.get(addr);
    if (localId !== undefined) {
      deletedIds.add(localId);
      ledger.markElementErased(localId, addr);
      ledger.removeElement(localId);
    }
  };

  // C3: `BeforeEraseElement` ALWAYS marks the previous element dead even if `sc-machine` immediately
  // recycled `addr` from its LIFO free-list within the same debounce window.
  // - Drop obsolete `directlyChangedAddrs` for erased addrs (unless re-added via `generatedAddrs`) so an
  //   unrelated foreign element recycling `addr` outside our workspace is never hydrated into `ledger`.
  // - Track all live erased addrs in `recycledLiveAddrs` so any recycled element legitimately discovered
  //   via `generatedAddrs` OR `expandStructures` (e.g. child of a newly created contour) hydrates as fresh!
  for (const addr of classified.erasedAddrs) {
    markDeadAddr(addr);
    if (!classified.generatedAddrs.has(addr)) {
      classified.directlyChangedAddrs.delete(addr);
    }
    const t = liveTypeByAddr.get(addr);
    if (t !== undefined && t.value > 0) {
      recycledLiveAddrs.add(addr);
    }
  }

  // Process contour removals before workspace/watched-structure removals so remaining-contour checks are exact.
  for (const [memberAddr, contourAddrs] of classified.removedContourMembers) {
    const t = liveTypeByAddr.get(memberAddr);
    if (t === undefined || t.value === 0) {
      markDeadAddr(memberAddr);
      continue;
    }
    const memberId = ctx.existingIdByAddr.get(memberAddr);
    if (memberId !== undefined) {
      for (const contourAddr of contourAddrs) {
        const contourId = ctx.existingIdByAddr.get(contourAddr);
        if (contourId !== undefined) {
          ledger.deleteContourMembershipArc(contourId, memberId);
        }
      }
      classified.directlyChangedAddrs.add(memberAddr);
    }
  }

  for (const memberAddr of classified.removedWorkspaceMembers.keys()) {
    const t = liveTypeByAddr.get(memberAddr);
    if (t === undefined || t.value === 0) {
      markDeadAddr(memberAddr);
      continue;
    }
    const memberId = ctx.existingIdByAddr.get(memberAddr);
    if (memberId !== undefined) {
      if (ctx.workspaceIdtf.length > 0) {
        ledger.deleteWorkspaceMembershipArc(ctx.workspaceIdtf, memberId);
      }
      const hasRemainingContour =
        ledger.getContourMembershipsForMember(memberId).size > 0 ||
        (classified.addedContourMembers.get(memberAddr)?.size ?? 0) > 0;
      const readdedElsewhere =
        classified.addedWorkspaceMembers.has(memberAddr) ||
        (classified.addedWatchedStructureMembers.get(memberAddr)?.size ?? 0) > 0 ||
        (watchedStructureArcs.get(memberAddr)?.size ?? 0) > 0;
      if (!hasRemainingContour && !readdedElsewhere) {
        deletedIds.add(memberId);
        ledger.removeElement(memberId);
      } else {
        classified.directlyChangedAddrs.add(memberAddr);
      }
    }
  }

  // M2: Detaching from an extra watched structure removes the element from view unless still attached elsewhere.
  for (const [memberAddr, removedStructs] of classified.removedWatchedStructureMembers) {
    for (const structAddr of removedStructs) {
      removeWatchedStructureArc(watchedStructureArcs, structAddr, memberAddr);
    }
    const t = liveTypeByAddr.get(memberAddr);
    if (t === undefined || t.value === 0) {
      markDeadAddr(memberAddr);
      continue;
    }
    const memberId = ctx.existingIdByAddr.get(memberAddr);
    if (memberId !== undefined && !deletedIds.has(memberId)) {
      const hasWorkspaceArc =
        (ctx.workspaceIdtf.length > 0 && ledger.getWorkspaceMembershipArc(ctx.workspaceIdtf, memberId) !== undefined) ||
        classified.addedWorkspaceMembers.has(memberAddr);
      const hasRemainingContour =
        ledger.getContourMembershipsForMember(memberId).size > 0 ||
        (classified.addedContourMembers.get(memberAddr)?.size ?? 0) > 0;
      const hasOtherWatched =
        (watchedStructureArcs.get(memberAddr)?.size ?? 0) > 0 ||
        (classified.addedWatchedStructureMembers.get(memberAddr)?.size ?? 0) > 0;
      if (!hasWorkspaceArc && !hasRemainingContour && !hasOtherWatched) {
        deletedIds.add(memberId);
        ledger.removeElement(memberId);
      }
    }
  }

  if (deadAddrs.length > 0) {
    ledger.markErased(deadAddrs);
  }

  // C1: If a previously empty `ConstNodeStructure` node received a child in this batch, hydrate it so
  // `reconcileHydratedEventDelta` promotes it cleanly to `kind: 'contour'`.
  for (const contours of classified.addedContourMembers.values()) {
    for (const contourAddr of contours.keys()) {
      const contourId = ctx.existingIdByAddr.get(contourAddr);
      const prevContour = contourId !== undefined ? ctx.trackedElementsById.get(contourId) : undefined;
      if (prevContour?.kind === 'node') {
        classified.directlyChangedAddrs.add(contourAddr);
      }
    }
  }

  const hydrateSet = new Set<ScAddr>();
  const canHydrateAddr = (addr: ScAddr): boolean =>
    (liveTypeByAddr.get(addr)?.value ?? 0) > 0 &&
    addr !== ctx.workspaceAddr &&
    (!ledger.isAuxAddr(addr) || recycledLiveAddrs.has(addr) || ctx.existingIdByAddr.has(addr));
  for (const addr of classified.generatedAddrs) {
    if (canHydrateAddr(addr)) hydrateSet.add(addr);
  }
  for (const addr of classified.directlyChangedAddrs) {
    if (canHydrateAddr(addr)) hydrateSet.add(addr);
  }

  let effectiveExistingIdByAddr = ctx.existingIdByAddr;
  if (classified.erasedAddrs.size > 0) {
    const stripped = new Map<ScAddr, string>(ctx.existingIdByAddr);
    for (const addr of classified.erasedAddrs) stripped.delete(addr);
    effectiveExistingIdByAddr = stripped;
  }
  const excludeAddrs = ctx.workspaceAddr !== null && ctx.workspaceAddr > 0 ? new Set([ctx.workspaceAddr]) : undefined;

  const hydrateList = [...hydrateSet];
  let hydratedProjection = null;
  if (hydrateList.length > 0) {
    const pulled = await puller.hydrateAddrs(hydrateList, {
      existingIdByAddr: effectiveExistingIdByAddr,
      ledger,
      expandStructures: true,
      excludeAddrs,
    });
    if (isStale()) return null;
    hydratedProjection = pulled.projection;
  }

  // M3: Hydrate any deferred `ConstCommonArc -> sc-link` pairs that were NOT folded as `nrel_main_idtf`/`nrel_system_identifier`.
  if (deferredAuxCandidates.length > 0) {
    const extraHydrate = new Set<ScAddr>();
    for (const cand of deferredAuxCandidates) {
      if (
        ledger.isAuxAddr(cand.connectorAddr) ||
        isSharedMainIdtfArc(ledger, effectiveExistingIdByAddr, cand.subscribedAddr, cand.connectorAddr)
      ) {
        continue;
      }
      if (canHydrateAddr(cand.connectorAddr)) extraHydrate.add(cand.connectorAddr);
      if (canHydrateAddr(cand.otherAddr)) extraHydrate.add(cand.otherAddr);
    }
    if (extraHydrate.size > 0) {
      const extraPulled = await puller.hydrateAddrs([...extraHydrate], {
        existingIdByAddr: effectiveExistingIdByAddr,
        ledger,
        expandStructures: true,
        excludeAddrs,
      });
      if (isStale()) return null;
      hydratedProjection = mergeHydratedProjections(hydratedProjection, extraPulled.projection);
    }
  }

  if (ctx.isolationEpoch !== undefined && getTrackedContext().isolationEpoch !== ctx.isolationEpoch) return null;

  const delta = reconcileHydratedEventDelta({
    hydratedProjection,
    classified,
    deletedIds,
    recycledAddrs: recycledLiveAddrs,
    workspaceAddr: ctx.workspaceAddr,
    workspaceIdtf: ctx.workspaceIdtf,
    existingIdByAddr: effectiveExistingIdByAddr,
    trackedElementsById: ctx.trackedElementsById,
    ledger,
  });

  if (delta.created.length === 0 && delta.updated.length === 0 && delta.deletedIds.length === 0) {
    return null;
  }
  return delta;
}
