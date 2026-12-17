/*
 * Semantic graph pusher (`SemanticDocumentProjection` / `ScMemoryDelta` -> `sc-server@0.10.2`).
 * - Pushes pure OSTIS 0.10 semantics in topological `create_elements` batches (`topoSort`).
 * - Attaches top-level elements to `workspaceIdtf` (`ostis_studio_workspace` by default).
 * - Preserves `memberContourIds` for visual clones inside contours and pair endpoints in contours.
 * - Reuses existing `system_idtf` keynodes via read-only `find` before creating new ones.
 * - Handles `erase + recreate + reattach` on incompatible `scType` or pair endpoint changes.
 * - Honors `AuxAddrLedger` Undo tombstones (`erasedAddrs`) and performs best-effort rollback
 *   of `createdThisTx` on partial errors without ever deleting pre-existing KB elements.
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
import type { ScType } from '../core/scType.ts';
import type { AuxAddrLedger, ReusedKeynodeRecord } from './auxAddrLedger.ts';
import { encodeScgContentForWire } from './contentCodec.ts';
import { makeAfaTemplate, mapWithConcurrency } from './graphPullHydration.ts';
import { collectRequiredPushKeynodes, planElementAuxSync } from './graphPushAuxPlanner.ts';
import {
  collectContourMembershipDiffIds,
  collectRecreateClosure,
  commitRemovedAuxFromLedger,
  commitStagedPushLedger,
  computeDesiredContourMemberships,
  isLinkProjection,
  normalizePushScType,
  orderCreationsTopologically,
  ScCreateBatchBuilder,
  type GraphPushOptions,
  type PendingLedgerState,
  type PushMutationCallback,
  type ScGraphPushPort,
} from './graphPushHelpers.ts';
import {
  buildClaimedSystemIdtfSet,
  reuseExistingSystemKeynodes,
  verifyExistingSystemIdtfs,
} from './graphPushKeynodes.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { ScServerError, type ScSetLinkContentItem } from './types.ts';

export type { GraphPushOptions, PushMutationCallback, ScGraphPushPort };

/**
 * Semantic graph pusher synchronizing `SemanticDocumentProjection` and `ScMemoryDelta`
 * to an unmodified `sc-server@0.10.2+` instance while maintaining `AuxAddrLedger` consistency.
 */
export class GraphPusher {
  private readonly client: ScGraphPushPort;
  private readonly keynodes: KeynodeCache;
  private readonly ledger: AuxAddrLedger;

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
    return this.executePush(delta, projection, options, true);
  }

  /** Pushes an incremental `ScMemoryDelta` against the current `projection`. */
  async pushDelta(
    delta: ScMemoryDelta,
    projection: SemanticDocumentProjection,
    options?: GraphPushOptions,
  ): Promise<ScMemorySyncReport> {
    return this.executePush(delta, projection, options, false);
  }

  private async executePush(
    delta: ScMemoryDelta,
    projection: SemanticDocumentProjection,
    options: GraphPushOptions | undefined,
    isFullProjection: boolean,
  ): Promise<ScMemorySyncReport> {
    const warnings: string[] = [];
    const workspaceIdtf = options?.workspaceIdtf !== undefined ? options.workspaceIdtf.trim() : DEFAULT_WORKSPACE_IDTF;
    const deletedIdSet = new Set<string>(delta.deletedIds);
    const createdThisTx: ScAddr[] = [];
    const assignedAddrs = new Map<string, ScAddr>();

    // 1. Collect candidate live `ScAddr`s (excluding Undo tombstones in `ledger.isErased`).
    const liveAddrById = new Map<string, ScAddr>();
    const toCheckLive: Array<{ readonly id: string; readonly addr: ScAddr }> = [];
    for (const [id, el] of projection.elements) {
      if (deletedIdSet.has(id)) continue;
      const addr = el.scAddr ?? options?.knownAddrsById?.get(id);
      if (addr !== undefined && addr > 0 && !this.ledger.isErased(addr)) {
        liveAddrById.set(id, addr);
        toCheckLive.push({ id, addr });
      }
    }

    const liveTypeById = new Map<string, ScType>();
    const vanishedIds = new Set<string>();
    if (toCheckLive.length > 0) {
      const checked = await this.client.checkElements(
        toCheckLive.map((item) => item.addr),
        options,
      );
      for (let i = 0; i < toCheckLive.length; i++) {
        const item = toCheckLive[i]!;
        const liveType = checked[i]!;
        if (liveType.value === 0) {
          liveAddrById.delete(item.id);
          vanishedIds.add(item.id);
          this.ledger.markErased([item.addr]);
          this.ledger.removeElement(item.id);
          warnings.push(`Element "${item.id}": previously bound addr ${item.addr} no longer exists; recreating`);
        } else {
          liveTypeById.set(item.id, liveType);
        }
      }
    }

    const touchedIds = new Set<string>(vanishedIds);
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

      const liveType = liveTypeById.get(id)!;
      if (liveType.value !== desiredType) {
        const reusedRec = this.ledger.getReusedKeynode(id);
        if (
          reusedRec !== undefined &&
          reusedRec.addr === existingAddr &&
          reusedRec.desiredType === desiredType &&
          reusedRec.liveType === liveType.value
        ) {
          warnings.push(
            `Reused existing keynode "${reusedRec.idtf}" (addr ${existingAddr}) with live ScType 0x${liveType.value.toString(16)} instead of 0x${desiredType.toString(16)}`,
          );
        } else {
          seedRecreateIds.add(id);
          continue;
        }
      }

      if (el.kind === 'pair') {
        const prevEl = options?.previousProjection?.elements.get(id);
        const endpointsAlive =
          el.beginId !== undefined &&
          el.endId !== undefined &&
          liveAddrById.has(el.beginId) &&
          liveAddrById.has(el.endId);
        if (!endpointsAlive) {
          seedRecreateIds.add(id);
        } else if (prevEl !== undefined && prevEl.kind === 'pair') {
          if (prevEl.beginId !== el.beginId || prevEl.endId !== el.endId) seedRecreateIds.add(id);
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

    if (pairsNeedingAfaCheck.length > 0) {
      await mapWithConcurrency(pairsNeedingAfaCheck, 16, async ({ el, addr }) => {
        const desiredBeginAddr = el.beginId !== undefined ? liveAddrById.get(el.beginId) : undefined;
        const desiredEndAddr = el.endId !== undefined ? liveAddrById.get(el.endId) : undefined;
        if (desiredBeginAddr === undefined || desiredEndAddr === undefined) {
          seedRecreateIds.add(el.id);
          return;
        }
        const matches = await this.client.searchByTemplate(makeAfaTemplate(addr), undefined, options);
        const match = matches[0];
        const srcIdx = match?.aliases['_src'] ?? 0;
        const trgIdx = match?.aliases['_trg'] ?? 2;
        if (match === undefined || match.addrs[srcIdx] !== desiredBeginAddr || match.addrs[trgIdx] !== desiredEndAddr) {
          seedRecreateIds.add(el.id);
        }
      });
    }

    const recreateIds = collectRecreateClosure(seedRecreateIds, projection.elements, deletedIdSet);

    // 3. Delete explicitly deleted elements + old instances of recreated elements BEFORE keynode reuse!
    // (Prevents reusing an `ScAddr` that is about to be deleted when deleting & recreating the same `systemIdtf`.)
    const brandNewElementIds = new Set<string>(newElementIds);
    await this.deleteRemovedAndRecreated(
      deletedIdSet,
      recreateIds,
      newElementIds,
      projection.elements,
      liveAddrById,
      options,
    );

    // 4. Reuse existing KB keynodes for brand-new (non-recreated) nodes/contours with `systemIdtf` (read-only `find`).
    const stagedReusedKeynodes: Array<{ readonly elementId: string; readonly record: ReusedKeynodeRecord }> = [];
    const reusedSystemIdtfIds = await reuseExistingSystemKeynodes(
      this.client,
      this.keynodes,
      this.ledger,
      brandNewElementIds,
      newElementIds,
      projection.elements,
      liveAddrById,
      liveTypeById,
      normalizedTypeById,
      assignedAddrs,
      stagedReusedKeynodes,
      warnings,
      options,
    );

    // 5. Resolve all required auxiliary keynodes in one batch.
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

    // Verify existing elements lacking a ledger `systemIdtf` record (e.g. empty ledger) to avoid duplicate idtf triples.
    const verifiedExistingSystemIdtfIds = await verifyExistingSystemIdtfs(
      this.keynodes,
      this.ledger,
      elementsToProcess,
      newElementIds,
      reusedSystemIdtfIds,
      projection.elements,
      liveAddrById,
      options,
    );

    const keynodeSpecs = collectRequiredPushKeynodes(
      this.ledger,
      workspaceIdtf,
      elementsToProcess,
      newElementIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
      projection.elements,
    );
    const resolvedKeynodes =
      keynodeSpecs.length > 0 ? await this.keynodes.resolveKeynodes(keynodeSpecs, options) : new Map<string, ScAddr>();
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
      removedSystemIdtfs: [],
      removedFormats: [],
    };

    const toCreateModels: SemanticElementProjection[] = [];
    for (const id of newElementIds) {
      const el = projection.elements.get(id);
      if (el !== undefined && normalizedTypeById.has(id)) toCreateModels.push(el);
    }

    for (const el of orderCreationsTopologically(toCreateModels, warnings)) {
      const normType = normalizedTypeById.get(el.id)!;
      if (el.kind === 'contour') {
        builder.pushElement(el.id, { el: 'node', type: normType });
      } else if (isLinkProjection(el)) {
        const encoded = encodeScgContentForWire(el.content, el.id);
        if (encoded.warning !== undefined) warnings.push(encoded.warning);
        builder.pushElement(el.id, {
          el: 'link',
          type: normType,
          content: encoded.wireValue,
          contentType: encoded.wireType,
        });
      } else if (el.kind === 'node') {
        builder.pushElement(el.id, { el: 'node', type: normType });
      } else {
        const src = el.beginId !== undefined ? builder.resolveEndpoint(el.beginId, liveAddrById) : undefined;
        const trg = el.endId !== undefined ? builder.resolveEndpoint(el.endId, liveAddrById) : undefined;
        if (src === undefined || trg === undefined) {
          warnings.push(`Skipped pair "${el.id}" with unresolved endpoint ("${el.beginId}" -> "${el.endId}")`);
          continue;
        }
        builder.pushElement(el.id, { el: 'edge', type: normType, src, trg });
      }
    }

    const claimedSystemIdtfsInTx = buildClaimedSystemIdtfSet(
      projection.elements,
      deletedIdSet,
      newElementIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
      this.ledger,
    );

    const auxCtx = {
      ledger: this.ledger,
      keynodes: this.keynodes,
      workspaceIdtf,
      workspaceAddr,
      resolvedKeynodes,
      liveAddrById,
      previousProjection: options?.previousProjection,
      newElementIds,
      reusedSystemIdtfIds,
      verifiedExistingSystemIdtfIds,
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
      const targetRef = builder.resolveEndpoint(id, liveAddrById);
      if (targetRef !== undefined) planElementAuxSync(el, targetRef, auxCtx);
    }

    // 7. Execute mutations with best-effort rollback of `createdThisTx` on partial failure.
    try {
      if (staleAuxToDelete.size > 0) {
        const staleList = [...staleAuxToDelete];
        await this.client.deleteElements(staleList, options);
        this.ledger.markErased(staleList);
        commitRemovedAuxFromLedger(this.ledger, pending);
        options?.mutationHook?.onDeletedAddrs?.(staleList);
      }

      let createdAddrs: ScAddr[] = [];
      if (builder.items.length > 0) {
        createdAddrs = await this.client.createElements(builder.items, options);
        createdThisTx.push(...createdAddrs);
        options?.mutationHook?.onCreatedAddrs?.(createdAddrs);
      }

      if (linkUpdates.length > 0) {
        await this.client.setLinkContents(linkUpdates, options);
        options?.mutationHook?.onUpdatedLinkAddrs?.(linkUpdates.map((item) => item.addr));
      }

      commitStagedPushLedger(this.ledger, pending, createdAddrs, assignedAddrs);
    } catch (err) {
      if (createdThisTx.length > 0) {
        try {
          await this.client.deleteElements(createdThisTx, options);
          this.ledger.markErased(createdThisTx);
          options?.mutationHook?.onDeletedAddrs?.(createdThisTx);
        } catch (rollbackErr) {
          const origMsg = err instanceof Error ? err.message : String(err);
          const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          throw new ScServerError(
            err instanceof ScServerError ? err.code : 'RPC_ERROR',
            `Push failed (${origMsg}); best-effort rollback of ${createdThisTx.length} element(s) also failed (${rbMsg})`,
            { cause: err },
          );
        }
      }
      throw err;
    }

    return {
      syncedCount: elementsToProcess.size + deletedIdSet.size,
      assignedAddrs,
      warnings,
      ...(workspaceIdtf.length > 0 ? { workspaceIdtf } : {}),
    };
  }

  private async deleteRemovedAndRecreated(
    deletedIdSet: ReadonlySet<string>,
    recreateIds: ReadonlySet<string>,
    newElementIds: Set<string>,
    elements: ReadonlyMap<string, SemanticElementProjection>,
    liveAddrById: Map<string, ScAddr>,
    options: GraphPushOptions | undefined,
  ): Promise<void> {
    const addrsToDelete = new Set<ScAddr>();
    const invalidatedIdtfs = new Set<string>();

    // Collect addresses read-only FIRST so a failed `deleteElements` RPC never wipes `ledger`!
    for (const delId of deletedIdSet) {
      const prevEl = options?.previousProjection?.elements.get(delId);
      const addr = prevEl?.scAddr ?? options?.knownAddrsById?.get(delId);
      if (addr !== undefined && addr > 0 && !this.ledger.isErased(addr)) addrsToDelete.add(addr);
      if (prevEl !== undefined && prevEl.systemIdtf.length > 0) invalidatedIdtfs.add(prevEl.systemIdtf);
      const sysRec = this.ledger.getSystemIdtfRecord(delId);
      if (sysRec !== undefined) invalidatedIdtfs.add(sysRec.idtf);
      for (const auxAddr of this.ledger.collectElementAuxAddrs(delId)) {
        if (!this.ledger.isErased(auxAddr)) addrsToDelete.add(auxAddr);
      }
    }

    for (const recId of recreateIds) {
      const oldAddr = liveAddrById.get(recId);
      if (oldAddr !== undefined && oldAddr > 0 && !this.ledger.isErased(oldAddr)) addrsToDelete.add(oldAddr);
      const prevEl = options?.previousProjection?.elements.get(recId) ?? elements.get(recId);
      if (prevEl !== undefined && prevEl.systemIdtf.length > 0) invalidatedIdtfs.add(prevEl.systemIdtf);
      const sysRec = this.ledger.getSystemIdtfRecord(recId);
      if (sysRec !== undefined) invalidatedIdtfs.add(sysRec.idtf);
      for (const auxAddr of this.ledger.collectElementAuxAddrs(recId)) {
        if (!this.ledger.isErased(auxAddr)) addrsToDelete.add(auxAddr);
      }
    }

    if (addrsToDelete.size > 0) {
      const delList = [...addrsToDelete];
      await this.client.deleteElements(delList, options);
      this.ledger.markErased(delList);
      options?.mutationHook?.onDeletedAddrs?.(delList);
      for (const idtf of invalidatedIdtfs) this.keynodes.invalidate(idtf);
    }

    for (const delId of deletedIdSet) this.ledger.removeElement(delId);
    for (const recId of recreateIds) {
      liveAddrById.delete(recId);
      this.ledger.removeElement(recId);
      newElementIds.add(recId);
    }
  }
}
