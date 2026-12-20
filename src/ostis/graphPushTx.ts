/*
 * Transaction planning, client-side pre-validation, protected-keynode deletion guard,
 * ledger commit, safe mutation-hook invocation, and best-effort rollback helpers
 * extracted from `graphPusher.ts` to keep every module cleanly <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, SemanticElementProjection } from '../core/ostisBoundary.ts';
import type { ScType } from '../core/scType.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import { encodeScgContentForWire } from './contentCodec.ts';
import { makeAfaTemplate, mapWithConcurrency } from './graphPullHydration.ts';
import {
  commitStagedPushLedger,
  isLinkProjection,
  orderCreationsTopologically,
  ScCreateBatchBuilder,
  type CreatedConnectorMutation,
  type GraphPushOptions,
  type PendingLedgerState,
  type ScGraphPushPort,
} from './graphPushHelpers.ts';
import { mainIdtfCheckKey } from './graphPushKeynodes.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { isCoreSystemKeynodeIdtf } from './keynodeConstants.ts';
import { ScServerError, type ScConstructionItem, type ScSetLinkContentItem } from './types.ts';
import { serializeCreateElementsPayload, serializeSetLinkContentsPayload, unwrapScTypeBits } from './wireCodec.ts';
import { assertScAddr } from './wireValidation.ts';

/** Result of single-RPC liveness verification for canonical elements and tracked `mainIdtf` links (C1, C6). */
export interface LiveCheckBatchResult {
  readonly liveAddrById: Map<string, ScAddr>;
  readonly liveTypeById: Map<string, ScType>;
  readonly vanishedIds: Set<string>;
  readonly deadMainIdtfKeys: Set<string>;
}

/** Verifies candidate canonical `ScAddr`s + tracked `mainIdtf` links & commonArcs in ONE `checkElements` RPC (C1, C6). */
export async function verifyLiveElementsAndMainLinks(
  client: ScGraphPushPort,
  ledger: AuxAddrLedger,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  deletedIdSet: ReadonlySet<string>,
  replacedIds: ReadonlySet<string>,
  warnings: string[],
  options: GraphPushOptions | undefined,
): Promise<LiveCheckBatchResult> {
  const liveAddrById = new Map<string, ScAddr>();
  const toCheckLive: Array<{ readonly id: string; readonly addr: ScAddr }> = [];
  const mainLinksToCheck: Array<{ readonly key: string; readonly linkAddr: ScAddr; readonly commonArcAddr: ScAddr }> =
    [];

  for (const [id, el] of elements) {
    if (deletedIdSet.has(id)) continue;
    const rawAddr = replacedIds.has(id)
      ? (options?.previousProjection?.elements.get(id)?.scAddr ?? el.scAddr ?? options?.knownAddrsById?.get(id))
      : (el.scAddr ?? options?.knownAddrsById?.get(id));
    if (rawAddr !== undefined && rawAddr > 0 && !ledger.isElementErased(id, rawAddr) && !ledger.isErased(rawAddr)) {
      liveAddrById.set(id, rawAddr);
      toCheckLive.push({ id, addr: rawAddr });

      if (!replacedIds.has(id)) {
        for (const [lang, rec] of ledger.getMainIdtfRecordsForElement(id)) {
          if (rec.linkAddr > 0 && !ledger.isErased(rec.linkAddr)) {
            mainLinksToCheck.push({
              key: mainIdtfCheckKey(id, lang),
              linkAddr: rec.linkAddr,
              commonArcAddr: rec.commonArcAddr,
            });
          }
        }
      }
    }
  }

  const liveTypeById = new Map<string, ScType>();
  const vanishedIds = new Set<string>();
  const deadMainIdtfKeys = new Set<string>();
  const batchCheckAddrs = toCheckLive.map((item) => item.addr);
  const mainLinkSlots: Array<{ readonly linkIdx: number; readonly arcIdx: number }> = [];
  for (const item of mainLinksToCheck) {
    const linkIdx = batchCheckAddrs.length;
    batchCheckAddrs.push(item.linkAddr);
    const arcIdx = item.commonArcAddr > 0 ? batchCheckAddrs.length : -1;
    if (arcIdx >= 0) batchCheckAddrs.push(item.commonArcAddr);
    mainLinkSlots.push({ linkIdx, arcIdx });
  }

  if (batchCheckAddrs.length > 0) {
    const checked = await client.checkElements(batchCheckAddrs, options);
    for (let i = 0; i < toCheckLive.length; i++) {
      const item = toCheckLive[i]!;
      const liveType = checked[i]!;
      if (liveType.value === 0) {
        liveAddrById.delete(item.id);
        vanishedIds.add(item.id);
        ledger.markErased([item.addr]);
        ledger.markElementErased(item.id, item.addr);
        ledger.removeElement(item.id);
        warnings.push(`Element "${item.id}": previously bound addr ${item.addr} no longer exists; recreating`);
      } else {
        ledger.unmarkErased(item.addr);
        liveTypeById.set(item.id, liveType);
      }
    }
    for (let i = 0; i < mainLinksToCheck.length; i++) {
      const item = mainLinksToCheck[i]!;
      const slot = mainLinkSlots[i]!;
      const linkType = checked[slot.linkIdx]!;
      const arcType = slot.arcIdx >= 0 ? checked[slot.arcIdx]! : undefined;
      if (!linkType.isLink() || (arcType !== undefined && !arcType.isCommonArc())) {
        deadMainIdtfKeys.add(item.key);
        if (linkType.value === 0) ledger.markErased([item.linkAddr]);
        if (arcType !== undefined && arcType.value === 0) ledger.markErased([item.commonArcAddr]);
      } else {
        ledger.unmarkErased(item.linkAddr);
        if (item.commonArcAddr > 0) ledger.unmarkErased(item.commonArcAddr);
      }
    }
  }

  return { liveAddrById, liveTypeById, vanishedIds, deadMainIdtfKeys };
}

/** Pure read-only deletion plan computed before executing any destructive RPC (C2, C5). */
export interface PlannedPushDeletions {
  readonly addrsToDelete: Set<ScAddr>;
  readonly invalidatedIdtfs: Set<string>;
  readonly erasedElementTargets: ReadonlyArray<{ readonly elementId: string; readonly addr: ScAddr }>;
  readonly deletedIdSet: ReadonlySet<string>;
  readonly recreateIds: ReadonlySet<string>;
}

/**
 * True when an element represents a reused KB keynode or core OSTIS system keynode
 * that must NEVER be physically erased or recreated on canvas deletion or `scType` edits (C2).
 */
export function isProtectedKeynodeElement(
  elementId: string,
  systemIdtf: string | undefined,
  prevEl: SemanticElementProjection | undefined,
  ledger: AuxAddrLedger,
  addr?: ScAddr,
): boolean {
  if (ledger.getReusedKeynode(elementId) !== undefined) return true;
  if (ledger.isProtectedKeynodeAddr(addr)) return true;
  if (systemIdtf !== undefined && isCoreSystemKeynodeIdtf(systemIdtf)) return true;
  if (prevEl !== undefined && isCoreSystemKeynodeIdtf(prevEl.systemIdtf)) return true;
  const sysRec = ledger.getSystemIdtfRecord(elementId);
  return sysRec !== undefined && isCoreSystemKeynodeIdtf(sysRec.idtf);
}

/**
 * Computes all addresses and `systemIdtf` cache keys scheduled for deletion/recreation read-only
 * so `reuseExistingSystemKeynodes` and `findOccupiedServerSystemIdtfs` exclude them BEFORE any RPC (C2, C5).
 */
export function planRemovedAndRecreatedDeletions(
  ledger: AuxAddrLedger,
  deletedIdSet: ReadonlySet<string>,
  recreateIds: ReadonlySet<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  liveAddrById: ReadonlyMap<string, ScAddr>,
  options: GraphPushOptions | undefined,
): PlannedPushDeletions {
  const addrsToDelete = new Set<ScAddr>();
  const invalidatedIdtfs = new Set<string>();
  const erasedElementTargets: Array<{ readonly elementId: string; readonly addr: ScAddr }> = [];

  // C8 guard: if a merged/collapsed element's live `ScAddr` is now claimed by a surviving element, never delete it.
  const survivingLiveAddrs = new Set<ScAddr>();
  for (const [id, addr] of liveAddrById) {
    if (!deletedIdSet.has(id) && !recreateIds.has(id) && addr > 0) survivingLiveAddrs.add(addr);
  }

  for (const delId of deletedIdSet) {
    const prevEl = options?.previousProjection?.elements.get(delId);
    const addr = prevEl?.scAddr ?? options?.knownAddrsById?.get(delId);
    if (addr !== undefined && survivingLiveAddrs.has(addr)) continue;

    if (isProtectedKeynodeElement(delId, undefined, prevEl, ledger, addr)) {
      // C2: NEVER delete the KB keynode or its server `nrel_system_identifier` — remove ONLY local membership arcs!
      for (const arcAddr of ledger.collectElementMembershipArcAddrs(delId)) {
        if (!ledger.isErased(arcAddr)) addrsToDelete.add(arcAddr);
      }
      continue;
    }

    let deletesServerElement = false;
    if (addr !== undefined && addr > 0 && !ledger.isErased(addr)) {
      addrsToDelete.add(addr);
      erasedElementTargets.push({ elementId: delId, addr });
      deletesServerElement = true;
    }
    const sysRec = ledger.getSystemIdtfRecord(delId);
    if (sysRec !== undefined) invalidatedIdtfs.add(sysRec.idtf);
    if ((deletesServerElement || sysRec !== undefined) && prevEl !== undefined && prevEl.systemIdtf.length > 0) {
      invalidatedIdtfs.add(prevEl.systemIdtf);
    }
    for (const auxAddr of ledger.collectElementAuxAddrs(delId)) {
      if (!ledger.isErased(auxAddr)) addrsToDelete.add(auxAddr);
    }
  }

  for (const recId of recreateIds) {
    const prevEl = options?.previousProjection?.elements.get(recId) ?? elements.get(recId);
    const oldAddr = liveAddrById.get(recId) ?? prevEl?.scAddr ?? options?.knownAddrsById?.get(recId);
    let deletesServerElement = false;
    if (oldAddr !== undefined && oldAddr > 0 && !ledger.isErased(oldAddr)) {
      addrsToDelete.add(oldAddr);
      erasedElementTargets.push({ elementId: recId, addr: oldAddr });
      deletesServerElement = true;
    }
    const sysRec = ledger.getSystemIdtfRecord(recId);
    if (sysRec !== undefined) invalidatedIdtfs.add(sysRec.idtf);
    if ((deletesServerElement || sysRec !== undefined) && prevEl !== undefined && prevEl.systemIdtf.length > 0) {
      invalidatedIdtfs.add(prevEl.systemIdtf);
    }
    for (const auxAddr of ledger.collectElementAuxAddrs(recId)) {
      if (!ledger.isErased(auxAddr)) addrsToDelete.add(auxAddr);
    }
  }

  return { addrsToDelete, invalidatedIdtfs, erasedElementTargets, deletedIdSet, recreateIds };
}

function collectCreatedConnectorMutations(
  items: readonly ScConstructionItem[],
  createdAddrs: readonly ScAddr[],
): CreatedConnectorMutation[] {
  const connectors: CreatedConnectorMutation[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.el !== 'edge') continue;
    const connectorAddr = createdAddrs[i] ?? 0;
    const srcAddr = ScCreateBatchBuilder.resolveRefToAddr(item.src, createdAddrs);
    const trgAddr = ScCreateBatchBuilder.resolveRefToAddr(item.trg, createdAddrs);
    if (connectorAddr > 0 && srcAddr > 0 && trgAddr > 0) {
      connectors.push({ connectorAddr, srcAddr, trgAddr, scType: unwrapScTypeBits(item.type) });
    }
  }
  return connectors;
}

function safeInvokeMutationHook(fn: (() => void) | undefined, warnings: string[], hookName: string): void {
  if (fn === undefined) return;
  try {
    fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`mutationHook.${hookName} threw an error: ${msg}`);
  }
}

/** Validates every outgoing wire payload client-side BEFORE issuing any destructive `deleteElements` RPC (C5). */
function validatePushTxPayloads(
  staleAuxToDelete: ReadonlySet<ScAddr>,
  deletePlan: PlannedPushDeletions,
  builder: ScCreateBatchBuilder,
  linkUpdates: readonly ScSetLinkContentItem[],
): void {
  for (const addr of staleAuxToDelete) {
    assertScAddr(addr, 'staleAux delete addr', 'delete_elements', false);
  }
  for (const addr of deletePlan.addrsToDelete) {
    assertScAddr(addr, 'delete_elements addr', 'delete_elements', false);
  }
  if (builder.items.length > 0) {
    serializeCreateElementsPayload(builder.items);
  }
  if (linkUpdates.length > 0) {
    serializeSetLinkContentsPayload(linkUpdates);
  }
}

/** Verifies surviving pair endpoints via O(1) `AFA` (accepting swapped ends for undirected `CommonEdge`, M6). */
export async function checkPairEndpointsViaAfa(
  client: ScGraphPushPort,
  pairsNeedingAfaCheck: ReadonlyArray<{ readonly el: SemanticElementProjection; readonly addr: ScAddr }>,
  liveAddrById: ReadonlyMap<string, ScAddr>,
  liveTypeById: ReadonlyMap<string, ScType>,
  seedRecreateIds: Set<string>,
  options: GraphPushOptions | undefined,
): Promise<void> {
  if (pairsNeedingAfaCheck.length === 0) return;
  await mapWithConcurrency(pairsNeedingAfaCheck, 16, async ({ el, addr }) => {
    const desiredBeginAddr = el.beginId !== undefined ? liveAddrById.get(el.beginId) : undefined;
    const desiredEndAddr = el.endId !== undefined ? liveAddrById.get(el.endId) : undefined;
    if (desiredBeginAddr === undefined || desiredEndAddr === undefined) {
      seedRecreateIds.add(el.id);
      return;
    }
    const matches = await client.searchByTemplate(makeAfaTemplate(addr), undefined, options);
    const match = matches[0];
    const srcIdx = match?.aliases['_src'] ?? 0;
    const trgIdx = match?.aliases['_trg'] ?? 2;
    const isUndirected = liveTypeById.get(el.id)?.isCommonEdge() === true;
    const a = match?.addrs[srcIdx];
    const b = match?.addrs[trgIdx];
    const endpointsMatch =
      match !== undefined &&
      ((a === desiredBeginAddr && b === desiredEndAddr) ||
        (isUndirected && a === desiredEndAddr && b === desiredBeginAddr));
    if (!endpointsMatch) seedRecreateIds.add(el.id);
  });
}

/** Appends topologically ordered canonical element creations (`contours -> nodes/links -> pairs`) into `builder`. */
export function appendCanonicalCreationsToBatch(
  builder: ScCreateBatchBuilder,
  newElementIds: ReadonlySet<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  normalizedTypeById: ReadonlyMap<string, number>,
  effectiveLiveAddrById: ReadonlyMap<string, ScAddr>,
  warnings: string[],
): void {
  const toCreateModels: SemanticElementProjection[] = [];
  for (const id of newElementIds) {
    const el = elements.get(id);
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
      const src = el.beginId !== undefined ? builder.resolveEndpoint(el.beginId, effectiveLiveAddrById) : undefined;
      const trg = el.endId !== undefined ? builder.resolveEndpoint(el.endId, effectiveLiveAddrById) : undefined;
      if (src === undefined || trg === undefined) {
        warnings.push(`Skipped pair "${el.id}" with unresolved endpoint ("${el.beginId}" -> "${el.endId}")`);
        continue;
      }
      builder.pushElement(el.id, { el: 'edge', type: normType, src, trg });
    }
  }
}

/**
 * Executes staged mutations in safe order:
 * 1. Client-side wire validation of all payloads (zero mutations on validation error).
 * 2. Create new/recreated elements (`unmarkErasedMany` immediately for C1 ScAddr recycling).
 * 3. Apply in-place `setLinkContents` updates (and sync updated `mainIdtf` texts into `ledger`).
 * 4. Delete stale aux + removed & old recreated instances in ONE RPC ONLY AFTER Step 2 & 3 succeed (C5!).
 * 5. Commit fresh ledger bindings & keynode invalidations; isolate every `mutationHook` via `try/catch` (M17).
 */
export async function executePushMutationTx(
  client: ScGraphPushPort,
  keynodes: KeynodeCache,
  ledger: AuxAddrLedger,
  staleAuxToDelete: ReadonlySet<ScAddr>,
  deletePlan: PlannedPushDeletions,
  builder: ScCreateBatchBuilder,
  linkUpdates: readonly ScSetLinkContentItem[],
  pending: PendingLedgerState,
  assignedAddrs: Map<string, ScAddr>,
  warnings: string[],
  options: GraphPushOptions | undefined,
): Promise<void> {
  validatePushTxPayloads(staleAuxToDelete, deletePlan, builder, linkUpdates);

  const createdThisTx: ScAddr[] = [];
  try {
    let createdAddrs: ScAddr[] = [];
    if (builder.items.length > 0) {
      createdAddrs = await client.createElements(builder.items, options);
      // C1: unmark newly allocated/recycled addresses immediately so they are never treated as tombstones.
      ledger.unmarkErasedMany(createdAddrs);
      createdThisTx.push(...createdAddrs);
      safeInvokeMutationHook(() => options?.mutationHook?.onCreatedAddrs?.(createdAddrs), warnings, 'onCreatedAddrs');
      if (options?.mutationHook?.onCreatedConnectors !== undefined) {
        const connectors = collectCreatedConnectorMutations(builder.items, createdAddrs);
        if (connectors.length > 0) {
          safeInvokeMutationHook(
            () => options.mutationHook?.onCreatedConnectors?.(connectors),
            warnings,
            'onCreatedConnectors',
          );
        }
      }
    }

    if (linkUpdates.length > 0) {
      await client.setLinkContents(linkUpdates, options);
      for (const { elementId, lang, text } of pending.updatedMainIdtfs) {
        const prev = ledger.getMainIdtfRecord(elementId, lang);
        if (prev !== undefined) ledger.setMainIdtfRecord(elementId, lang, { ...prev, text });
      }
      pending.updatedMainIdtfs.length = 0;
      safeInvokeMutationHook(
        () => options?.mutationHook?.onUpdatedLinkAddrs?.(linkUpdates.map((item) => item.addr)),
        warnings,
        'onUpdatedLinkAddrs',
      );
    }

    // Delete stale aux + removed/recreated elements ONLY AFTER creations & link updates succeed (C5).
    const combinedDeleteList = [...new Set<ScAddr>([...staleAuxToDelete, ...deletePlan.addrsToDelete])];
    if (combinedDeleteList.length > 0) {
      await client.deleteElements(combinedDeleteList, options);
      ledger.markErased(combinedDeleteList);
      for (const { elementId, addr } of deletePlan.erasedElementTargets) {
        ledger.markElementErased(elementId, addr);
      }
      for (const idtf of deletePlan.invalidatedIdtfs) keynodes.invalidate(idtf);
      for (const idtf of pending.invalidatedSystemIdtfs) keynodes.invalidate(idtf);
    }
    for (const delId of deletePlan.deletedIdSet) ledger.removeElement(delId);
    for (const recId of deletePlan.recreateIds) ledger.removeElement(recId);
    commitStagedPushLedger(ledger, pending, createdAddrs, assignedAddrs);
    if (combinedDeleteList.length > 0) {
      safeInvokeMutationHook(
        () => options?.mutationHook?.onDeletedAddrs?.(combinedDeleteList),
        warnings,
        'onDeletedAddrs',
      );
    }
  } catch (err) {
    if (createdThisTx.length > 0) {
      try {
        await client.deleteElements(createdThisTx, options);
        ledger.markErased(createdThisTx);
        safeInvokeMutationHook(
          () => options?.mutationHook?.onDeletedAddrs?.(createdThisTx),
          warnings,
          'onDeletedAddrs',
        );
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
}
