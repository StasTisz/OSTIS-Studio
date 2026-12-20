/*
 * Semantic graph pusher (`SemanticDocumentProjection` / `ScMemoryDelta` -> `sc-server@0.10.2`).
 * - Enforces single-flight push mutual exclusion (rejecting reentrant concurrent pushes, C12).
 * - Pushes pure OSTIS 0.10 semantics in topological `create_elements` batches (`topoSort`).
 * - Protects `reusedKeynodes` and `CORE_SYSTEM_KEYNODE_IDTFS` from deletion/recreation (C2).
 * - Preserves `memberContourIds`, handles `kind` flips (`node` <-> `contour`, C10),
 *   undirected `CommonEdge` orientation (M6), externally vanished `mainIdtf` links (C6),
 *   and `sc-machine` 100% `ScAddr` recycling (C1, C11) with pre-validated rollback (C5).
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import {
  DEFAULT_WORKSPACE_IDTF,
  type ScAddr,
  type ScMemoryDelta,
  type ScMemorySyncReport,
  type SemanticDocumentProjection,
  type SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import type { AuxAddrLedger, ReusedKeynodeRecord } from './auxAddrLedger.ts';
import { planElementAuxSync } from './graphPushAuxPlanner.ts';
import {
  collectContourMembershipDiffIds,
  collectRecreateClosure,
  computeDesiredContourMemberships,
  normalizePushScType,
  ScCreateBatchBuilder,
  type CreatedConnectorMutation,
  type GraphPushOptions,
  type PendingLedgerState,
  type PushMutationCallback,
  type ScGraphPushPort,
} from './graphPushHelpers.ts';
import {
  buildClaimedSystemIdtfSet,
  collectRequiredPushKeynodes,
  findOccupiedServerSystemIdtfs,
  reuseExistingSystemKeynodes,
  verifyExistingSystemIdtfs,
} from './graphPushKeynodes.ts';
import {
  appendCanonicalCreationsToBatch,
  checkPairEndpointsViaAfa,
  executePushMutationTx,
  isProtectedKeynodeElement,
  planRemovedAndRecreatedDeletions,
  verifyLiveElementsAndMainLinks,
} from './graphPushTx.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { ScServerError, type ScSetLinkContentItem } from './types.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';

export type { CreatedConnectorMutation, GraphPushOptions, PushMutationCallback, ScGraphPushPort };

/**
 * Semantic graph pusher synchronizing `SemanticDocumentProjection` and `ScMemoryDelta`
 * to an unmodified `sc-server@0.10.2+` instance while maintaining `AuxAddrLedger` consistency.
 */
export class GraphPusher {
  private readonly client: ScGraphPushPort;
  private readonly keynodes: KeynodeCache;
  private readonly ledger: AuxAddrLedger;
  private pushInFlight = false;

  constructor(client: ScGraphPushPort, keynodes: KeynodeCache, ledger: AuxAddrLedger) {
    this.client = client;
    this.keynodes = keynodes;
    this.ledger = ledger;
  }

  /** Pushes a full `SemanticDocumentProjection` (reconciling existing elements and creating missing ones). */
  async pushProjection(
    projection: SemanticDocumentProjection,
    options?: GraphPushOptions,
  ): Promise<ScMemorySyncReport> {
    const delta: ScMemoryDelta = { created: [], updated: [...projection.elements.values()], deletedIds: [] };
    return this.runGuardedPush(delta, projection, options, true);
  }

  /** Pushes an incremental `ScMemoryDelta` against the current `projection`. */
  async pushDelta(
    delta: ScMemoryDelta,
    projection: SemanticDocumentProjection,
    options?: GraphPushOptions,
  ): Promise<ScMemorySyncReport> {
    return this.runGuardedPush(delta, projection, options, false);
  }

  private async runGuardedPush(
    delta: ScMemoryDelta,
    projection: SemanticDocumentProjection,
    options: GraphPushOptions | undefined,
    isFullProjection: boolean,
  ): Promise<ScMemorySyncReport> {
    if (this.pushInFlight) {
      throw new ScServerError('VALIDATION_ERROR', 'Push already in progress');
    }
    this.pushInFlight = true;
    try {
      return await this.executePush(delta, projection, options, isFullProjection);
    } finally {
      this.pushInFlight = false;
    }
  }

  private async executePush(
    delta: ScMemoryDelta,
    projection: SemanticDocumentProjection,
    options: GraphPushOptions | undefined,
    isFullProjection: boolean,
  ): Promise<ScMemorySyncReport> {
    const warnings: string[] = [];
    const workspaceIdtf = options?.workspaceIdtf !== undefined ? options.workspaceIdtf.trim() : DEFAULT_WORKSPACE_IDTF;
    if (workspaceIdtf.length > 0 && !isValidWireSystemIdtf(workspaceIdtf)) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `Invalid workspaceIdtf "${workspaceIdtf}": must be a valid ASCII system identifier`,
      );
    }

    // C10: separate kind-flipped elements (`deletedIds` ∩ `created` ∩ `projection`) from pure deletes!
    const rawDeletedIdSet = new Set<string>(delta.deletedIds);
    const replacedIds = new Set<string>();
    for (const el of delta.created) {
      if (rawDeletedIdSet.has(el.id) && projection.elements.has(el.id)) replacedIds.add(el.id);
    }
    const deletedIdSet = new Set<string>();
    for (const id of rawDeletedIdSet) {
      if (!replacedIds.has(id)) deletedIdSet.add(id);
    }

    const assignedAddrs = new Map<string, ScAddr>();

    // 1. Collect candidate live `ScAddr`s + tracked `mainIdtf` links & commonArcs in ONE `checkElements` batch (C1, C6).
    const { liveAddrById, liveTypeById, vanishedIds, deadMainIdtfKeys } = await verifyLiveElementsAndMainLinks(
      this.client,
      this.ledger,
      projection.elements,
      deletedIdSet,
      replacedIds,
      warnings,
      options,
    );

    const touchedIds = new Set<string>([...vanishedIds, ...replacedIds]);
    if (isFullProjection) {
      for (const id of projection.elements.keys()) {
        if (!deletedIdSet.has(id)) touchedIds.add(id);
      }
    } else {
      for (const el of delta.created) {
        if (!deletedIdSet.has(el.id) && projection.elements.has(el.id)) touchedIds.add(el.id);
      }
      for (const el of delta.updated) {
        if (!deletedIdSet.has(el.id) && projection.elements.has(el.id)) touchedIds.add(el.id);
      }
    }

    // 2. Classify elements into new vs in-place update vs `erase + recreate`.
    const normalizedTypeById = new Map<string, number>();
    for (const [id, el] of projection.elements) {
      if (deletedIdSet.has(id)) continue;
      const norm = normalizePushScType(el, warnings);
      if (norm !== null) normalizedTypeById.set(id, norm);
    }

    const seedRecreateIds = new Set<string>();
    const newElementIds = new Set<string>();
    const pairsNeedingAfaCheck: Array<{ readonly el: SemanticElementProjection; readonly addr: ScAddr }> = [];

    for (const id of touchedIds) {
      const el = projection.elements.get(id);
      const desiredType = normalizedTypeById.get(id);
      if (el === undefined || desiredType === undefined) continue;

      const existingAddr = liveAddrById.get(id);
      if (existingAddr === undefined) {
        newElementIds.add(id);
        continue;
      }

      const prevEl = options?.previousProjection?.elements.get(id);
      const isProtected = isProtectedKeynodeElement(id, el.systemIdtf, prevEl, this.ledger, existingAddr);

      if (replacedIds.has(id)) {
        if (isProtected) {
          warnings.push(
            `Protected keynode "${el.systemIdtf || prevEl?.systemIdtf || id}" (addr ${existingAddr}) cannot change kind; skipped recreation`,
          );
        } else {
          seedRecreateIds.add(id);
        }
        continue;
      }

      const liveType = liveTypeById.get(id)!;
      if (liveType.value !== desiredType) {
        if (isProtected) {
          // C2: NEVER delete or recreate reused or core system keynodes on `scType` change!
          const label = this.ledger.getReusedKeynode(id)?.idtf ?? (el.systemIdtf || prevEl?.systemIdtf || id);
          warnings.push(
            `Reused existing keynode "${label}" (addr ${existingAddr}) with live ScType 0x${liveType.value.toString(16)} instead of 0x${desiredType.toString(16)}`,
          );
        } else {
          seedRecreateIds.add(id);
          continue;
        }
      }

      if (el.kind === 'pair') {
        const endpointsAlive =
          el.beginId !== undefined &&
          el.endId !== undefined &&
          liveAddrById.has(el.beginId) &&
          liveAddrById.has(el.endId);
        if (!endpointsAlive) {
          seedRecreateIds.add(id);
        } else if (prevEl !== undefined && prevEl.kind === 'pair') {
          // M6: accept swapped `(B, A)` orientation for undirected `CommonEdge` (`<=>`)!
          const isUndirected = liveType.isCommonEdge();
          const sameEndpoints =
            (prevEl.beginId === el.beginId && prevEl.endId === el.endId) ||
            (isUndirected && prevEl.beginId === el.endId && prevEl.endId === el.beginId);
          if (!sameEndpoints) seedRecreateIds.add(id);
        } else {
          pairsNeedingAfaCheck.push({ el, addr: existingAddr });
        }
      }
    }

    // Also recreate any surviving pair whose endpoint vanished or lost its live ScAddr.
    for (const [id, el] of projection.elements) {
      if (el.kind !== 'pair' || deletedIdSet.has(id) || !liveAddrById.has(id)) continue;
      if (
        (el.beginId !== undefined && !liveAddrById.has(el.beginId)) ||
        (el.endId !== undefined && !liveAddrById.has(el.endId))
      ) {
        seedRecreateIds.add(id);
      }
    }

    await checkPairEndpointsViaAfa(
      this.client,
      pairsNeedingAfaCheck,
      liveAddrById,
      liveTypeById,
      seedRecreateIds,
      options,
    );

    const recreateIds = collectRecreateClosure(seedRecreateIds, projection.elements, deletedIdSet);

    // 3. Plan deletions read-only FIRST (ZERO destructive RPCs before validation/creation succeed, C5!).
    const brandNewElementIds = new Set<string>(newElementIds);
    const deletePlan = planRemovedAndRecreatedDeletions(
      this.ledger,
      deletedIdSet,
      recreateIds,
      projection.elements,
      liveAddrById,
      options,
    );
    const effectiveLiveAddrById = new Map<string, ScAddr>(liveAddrById);
    for (const recId of recreateIds) {
      effectiveLiveAddrById.delete(recId);
      newElementIds.add(recId);
    }

    // 4. Reuse existing KB keynodes for brand-new (non-recreated) nodes/contours, excluding planned deletes.
    const stagedReusedKeynodes: Array<{ readonly elementId: string; readonly record: ReusedKeynodeRecord }> = [];
    const reusedSystemIdtfIds = await reuseExistingSystemKeynodes(
      this.client,
      this.keynodes,
      this.ledger,
      brandNewElementIds,
      newElementIds,
      projection.elements,
      effectiveLiveAddrById,
      liveTypeById,
      normalizedTypeById,
      assignedAddrs,
      stagedReusedKeynodes,
      deletePlan.addrsToDelete,
      deletePlan.invalidatedIdtfs,
      warnings,
      options,
    );

    // 5. Compute elements to reconcile, verify existing & server-occupied `systemIdtf`s (C9), and resolve keynodes.
    const desiredMemberships = computeDesiredContourMemberships(projection.elements);
    const elementsToProcess = new Set<string>([...touchedIds, ...newElementIds, ...recreateIds]);
    for (const [contourId, members] of desiredMemberships.membersByContour) {
      if (elementsToProcess.has(contourId)) {
        for (const m of members) elementsToProcess.add(m);
      }
    }
    for (const diffId of collectContourMembershipDiffIds(
      projection.elements,
      deletedIdSet,
      desiredMemberships.contoursByMember,
      this.ledger,
      recreateIds,
    )) {
      elementsToProcess.add(diffId);
    }

    const verifiedExistingSystemIdtfIds = await verifyExistingSystemIdtfs(
      this.keynodes,
      this.ledger,
      elementsToProcess,
      newElementIds,
      reusedSystemIdtfIds,
      projection.elements,
      effectiveLiveAddrById,
      options,
    );

    const occupiedServerSystemIdtfs = await findOccupiedServerSystemIdtfs(
      this.keynodes,
      this.ledger,
      elementsToProcess,
      newElementIds,
      recreateIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
      projection.elements,
      effectiveLiveAddrById,
      deletePlan.addrsToDelete,
      deletePlan.invalidatedIdtfs,
      options,
    );

    const keynodeSpecs = collectRequiredPushKeynodes(
      this.ledger,
      workspaceIdtf,
      elementsToProcess,
      newElementIds,
      recreateIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
      occupiedServerSystemIdtfs,
      deadMainIdtfKeys,
      projection.elements,
    );
    const resolvedKeynodes =
      keynodeSpecs.length > 0 ? await this.keynodes.resolveKeynodes(keynodeSpecs, options) : new Map<string, ScAddr>();
    if (resolvedKeynodes.size > 0) this.ledger.unmarkErasedMany(resolvedKeynodes.values());
    const workspaceAddr = workspaceIdtf.length > 0 ? (resolvedKeynodes.get(workspaceIdtf) ?? 0) : 0;

    // 6. Build topological `create_elements` batch + link updates + stale aux deletions.
    const builder = new ScCreateBatchBuilder();
    const linkUpdates: ScSetLinkContentItem[] = [];
    const staleAuxToDelete = new Set<ScAddr>();
    const pending: PendingLedgerState = {
      bindings: builder.bindings,
      reusedKeynodes: stagedReusedKeynodes,
      updatedMainIdtfs: [],
      removedContourArcs: [],
      removedWorkspaceArcs: [],
      removedMainIdtfs: [],
      removedSharedMainIdtfs: [],
      removedSystemIdtfs: [],
      removedFormats: [],
      invalidatedSystemIdtfs: [],
    };

    appendCanonicalCreationsToBatch(
      builder,
      newElementIds,
      projection.elements,
      normalizedTypeById,
      effectiveLiveAddrById,
      warnings,
    );

    const claimedSystemIdtfsInTx = buildClaimedSystemIdtfSet(
      projection.elements,
      deletedIdSet,
      newElementIds,
      recreateIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
      this.ledger,
    );

    const auxCtx = {
      ledger: this.ledger,
      workspaceIdtf,
      workspaceAddr,
      resolvedKeynodes,
      liveAddrById: effectiveLiveAddrById,
      previousProjection: options?.previousProjection,
      newElementIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
      occupiedServerSystemIdtfs,
      deadMainIdtfKeys,
      recreateIds,
      desiredContoursByMember: desiredMemberships.contoursByMember,
      builder,
      linkUpdates,
      staleAuxToDelete,
      pending,
      claimedSystemIdtfsInTx,
      warnings,
    };

    for (const id of elementsToProcess) {
      const el = projection.elements.get(id);
      if (el === undefined || deletedIdSet.has(id)) continue;
      const targetRef = builder.resolveEndpoint(id, effectiveLiveAddrById);
      if (targetRef !== undefined) planElementAuxSync(el, targetRef, auxCtx);
    }

    // 7. Validate & execute transaction with best-effort rollback of `createdThisTx` on partial failure.
    await executePushMutationTx(
      this.client,
      this.keynodes,
      this.ledger,
      staleAuxToDelete,
      deletePlan,
      builder,
      linkUpdates,
      pending,
      assignedAddrs,
      warnings,
      options,
    );

    return {
      syncedCount: elementsToProcess.size + deletedIdSet.size,
      assignedAddrs,
      warnings,
      ...(workspaceIdtf.length > 0 ? { workspaceIdtf } : {}),
    };
  }
}
