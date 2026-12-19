/*
 * Auxiliary element reconciliation planners and staged ledger commit for `GraphPusher`:
 * handles `nrel_system_identifier`, `nrel_main_idtf` (including shared links), `nrel_format`,
 * contour membership arcs, and `ostis_studio_workspace` membership arcs cleanly outside the
 * main transaction orchestrator. Pure ES2023 without DOM, Node, or external dependencies.
 */

import { NO_PARENT } from '../core/document.ts';
import type { ScAddr, SemanticDocumentProjection, SemanticElementProjection } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type { AuxAddrLedger, SharedMainIdtfAuxRecord } from './auxAddrLedger.ts';
import {
  encodeScgContentForWire,
  NREL_FORMAT_IDTF,
  resolveFormatIdtfForContent,
  wireLinkContentChanged,
} from './contentCodec.ts';
import { isSafeRecordKey } from './graphPullHydration.ts';
import { isLinkProjection, type PendingLedgerState, type ScCreateBatchBuilder } from './graphPushHelpers.ts';
import { mainIdtfCheckKey } from './graphPushKeynodes.ts';
import { isCoreSystemKeynodeIdtf } from './keynodeConstants.ts';
import type { ScConnectorEndpointRef, ScSetLinkContentItem } from './types.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';

/** Shared context passed into `planElementAuxSync`. */
export interface AuxSyncContext {
  readonly ledger: AuxAddrLedger;
  readonly workspaceIdtf: string;
  readonly workspaceAddr: ScAddr;
  readonly resolvedKeynodes: ReadonlyMap<string, ScAddr>;
  readonly liveAddrById: ReadonlyMap<string, ScAddr>;
  readonly previousProjection?: SemanticDocumentProjection;
  readonly newElementIds: ReadonlySet<string>;
  readonly reusedSystemIdtfIds: ReadonlySet<string>;
  readonly verifiedExistingSystemIdtfIds: ReadonlySet<string>;
  readonly occupiedServerSystemIdtfs: ReadonlyMap<string, ScAddr>;
  readonly deadMainIdtfKeys: ReadonlySet<string>;
  readonly recreateIds: ReadonlySet<string>;
  readonly desiredContoursByMember: ReadonlyMap<string, ReadonlySet<string>>;
  readonly builder: ScCreateBatchBuilder;
  readonly linkUpdates: ScSetLinkContentItem[];
  readonly staleAuxToDelete: Set<ScAddr>;
  readonly pending: PendingLedgerState;
  readonly claimedSystemIdtfsInTx: Set<string>;
  readonly warnings: string[];
}

/** Adds `addr` to `staleAuxToDelete` ONLY when positive and NOT already marked erased (C11). */
function addLiveAuxToDelete(set: Set<ScAddr>, ledger: AuxAddrLedger, addr: ScAddr | undefined): void {
  if (addr !== undefined && Number.isInteger(addr) && addr > 0 && !ledger.isErased(addr)) {
    set.add(addr);
  }
}

function detachSharedMainIdtf(
  elementId: string,
  lang: string,
  sharedRec: SharedMainIdtfAuxRecord,
  ctx: AuxSyncContext,
): void {
  // Always detach ONLY this element's own `commonArcAddr` + `nrelArcAddr` (never mutating the shared
  // `linkAddr` or its `lang_*` arcs, so other pulled or unpulled targets sharing the link remain intact).
  addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, sharedRec.nrelArcAddr);
  addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, sharedRec.commonArcAddr);
  ctx.pending.removedSharedMainIdtfs.push({ elementId, lang });
}

/** Plans link content, `nrel_format`, `nrel_system_identifier`, `nrel_main_idtf`, contour & workspace arcs for one element. */
export function planElementAuxSync(
  el: SemanticElementProjection,
  targetRef: ScConnectorEndpointRef,
  ctx: AuxSyncContext,
): void {
  const id = el.id;
  const isRecreated = ctx.recreateIds.has(id);
  const isFresh = ctx.newElementIds.has(id);
  const isReused = ctx.reusedSystemIdtfIds.has(id);
  const existingAddr = ctx.liveAddrById.get(id);

  // 1. In-place `sc-link` content update (skip unchanged links to avoid re-uploading large media payloads!)
  if (!isFresh && existingAddr !== undefined && isLinkProjection(el)) {
    const prevEl = ctx.previousProjection?.elements.get(id);
    const shouldWrite = prevEl === undefined || wireLinkContentChanged(prevEl.content, el.content, id);
    if (shouldWrite) {
      const encoded = encodeScgContentForWire(el.content, id);
      if (encoded.warning !== undefined) ctx.warnings.push(encoded.warning);
      ctx.linkUpdates.push({ addr: existingAddr, type: encoded.wireType, data: encoded.wireValue });
    }
  }

  // 2. `nrel_format` for links
  if (isLinkProjection(el)) {
    const desiredFormat = resolveFormatIdtfForContent(el.content);
    const prevFmt = isRecreated ? undefined : ctx.ledger.getFormatRecord(id);
    const prevFmtAlive = prevFmt !== undefined && !ctx.ledger.isErased(prevFmt.commonArcAddr);
    if (prevFmt !== undefined && (!prevFmtAlive || prevFmt.formatIdtf !== desiredFormat)) {
      if (prevFmtAlive) {
        addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevFmt.nrelArcAddr);
        addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevFmt.commonArcAddr);
      }
      ctx.pending.removedFormats.push(id);
    }
    if (desiredFormat !== undefined && (!prevFmtAlive || prevFmt?.formatIdtf !== desiredFormat)) {
      const nrelFmtAddr = ctx.resolvedKeynodes.get(NREL_FORMAT_IDTF) ?? 0;
      const fmtNodeAddr = ctx.resolvedKeynodes.get(desiredFormat) ?? 0;
      if (nrelFmtAddr > 0 && fmtNodeAddr > 0) {
        const commonArcRef = ctx.builder.pushItem({
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: targetRef,
          trg: { type: 'addr', value: fmtNodeAddr },
        });
        const nrelArcRef = ctx.builder.pushItem({
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelFmtAddr },
          trg: { type: 'ref', value: commonArcRef },
        });
        ctx.builder.bindings.push({
          kind: 'format',
          elementId: id,
          formatIdtf: desiredFormat,
          commonArcRef,
          nrelArcRef,
        });
      }
    }
  }

  // 3. `nrel_system_identifier`
  planSystemIdtfSync(el, targetRef, isReused, isRecreated, ctx);

  // 4. `nrel_main_idtf`
  planMainIdtfSync(el, targetRef, isFresh, isRecreated, ctx);

  // 5. Contour membership arcs (including `memberContourIds` clones & pair endpoints in contours)
  const desiredContours = ctx.desiredContoursByMember.get(id) ?? new Set<string>();
  const prevContours = isRecreated ? new Map() : ctx.ledger.getContourMembershipsForMember(id);
  for (const [prevContourId, rec] of prevContours) {
    const expectedContourAddr = ctx.liveAddrById.get(prevContourId);
    if (ctx.recreateIds.has(prevContourId)) {
      // Old contour will be deleted in Step D (cascade-erasing this arc); only clear the ledger entry.
      ctx.pending.removedContourArcs.push({ contourId: prevContourId, memberId: id });
      continue;
    }
    if (
      !desiredContours.has(prevContourId) ||
      (existingAddr !== undefined && rec.memberAddr !== existingAddr) ||
      (expectedContourAddr !== undefined && rec.contourAddr !== expectedContourAddr)
    ) {
      addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, rec.arcAddr);
      ctx.pending.removedContourArcs.push({ contourId: prevContourId, memberId: id });
    }
  }
  for (const contourId of desiredContours) {
    const contourRef = ctx.builder.resolveEndpoint(contourId, ctx.liveAddrById);
    if (contourRef === undefined) continue;
    const prevRec = isRecreated ? undefined : ctx.ledger.getContourMembershipArc(contourId, id);
    const alreadyValid =
      prevRec !== undefined &&
      !ctx.ledger.isErased(prevRec.arcAddr) &&
      !ctx.recreateIds.has(contourId) &&
      !isFresh &&
      contourRef.type === 'addr' &&
      targetRef.type === 'addr' &&
      prevRec.contourAddr === contourRef.value &&
      prevRec.memberAddr === targetRef.value;
    if (!alreadyValid) {
      const arcRef = ctx.builder.pushItem({
        el: 'edge',
        type: ScType.ConstPermPosArc,
        src: contourRef,
        trg: targetRef,
      });
      ctx.builder.bindings.push({
        kind: 'contourArc',
        contourId,
        memberId: id,
        arcRef,
        contourRef,
        memberRef: targetRef,
      });
    }
  }

  // 6. Workspace membership arc (`ostis_studio_workspace`)
  if (ctx.workspaceAddr > 0) {
    const isWorkspaceItself =
      el.systemIdtf === ctx.workspaceIdtf || (targetRef.type === 'addr' && targetRef.value === ctx.workspaceAddr);
    const isTopLevel = el.parentId === NO_PARENT && !isWorkspaceItself;
    const prevWs = isRecreated ? undefined : ctx.ledger.getWorkspaceMembershipArc(ctx.workspaceIdtf, id);
    if (!isTopLevel && prevWs !== undefined) {
      addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevWs.arcAddr);
      ctx.pending.removedWorkspaceArcs.push({ workspaceIdtf: ctx.workspaceIdtf, memberId: id });
    } else if (isTopLevel) {
      const alreadyValid =
        prevWs !== undefined &&
        !ctx.ledger.isErased(prevWs.arcAddr) &&
        !isFresh &&
        targetRef.type === 'addr' &&
        prevWs.contourAddr === ctx.workspaceAddr &&
        prevWs.memberAddr === targetRef.value;
      if (!alreadyValid) {
        if (prevWs !== undefined) {
          addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevWs.arcAddr);
          ctx.pending.removedWorkspaceArcs.push({ workspaceIdtf: ctx.workspaceIdtf, memberId: id });
        }
        const arcRef = ctx.builder.pushItem({
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: ctx.workspaceAddr },
          trg: targetRef,
        });
        ctx.builder.bindings.push({
          kind: 'workspaceArc',
          workspaceIdtf: ctx.workspaceIdtf,
          workspaceAddr: ctx.workspaceAddr,
          memberId: id,
          arcRef,
          memberRef: targetRef,
        });
      }
    }
  }
}

function planSystemIdtfSync(
  el: SemanticElementProjection,
  targetRef: ScConnectorEndpointRef,
  isReused: boolean,
  isRecreated: boolean,
  ctx: AuxSyncContext,
): void {
  const prevSys = isRecreated ? undefined : ctx.ledger.getSystemIdtfRecord(el.id);
  const desiredIdtf = el.systemIdtf;

  if (desiredIdtf.length > 0 && !isValidWireSystemIdtf(desiredIdtf)) {
    ctx.warnings.push(`Element "${el.id}": skipped invalid systemIdtf "${desiredIdtf}"`);
    return;
  }

  // Never rename or append a second `nrel_system_identifier` on reused or core KB keynodes (C2, C9).
  const reusedRec = isRecreated ? undefined : ctx.ledger.getReusedKeynode(el.id);
  const existingAddr = ctx.liveAddrById.get(el.id);
  const prevProjIdtf = ctx.previousProjection?.elements.get(el.id)?.systemIdtf;
  const isProtectedByAddr = !isRecreated && ctx.ledger.isProtectedKeynodeAddr(existingAddr);
  const protectedIdtf =
    reusedRec?.idtf ??
    (prevSys !== undefined && isCoreSystemKeynodeIdtf(prevSys.idtf) ? prevSys.idtf : undefined) ??
    (prevProjIdtf !== undefined && isCoreSystemKeynodeIdtf(prevProjIdtf) ? prevProjIdtf : undefined) ??
    (isProtectedByAddr ? (prevSys?.idtf ?? prevProjIdtf ?? desiredIdtf) : undefined);
  if (isReused || protectedIdtf !== undefined) {
    if (protectedIdtf !== undefined && desiredIdtf !== protectedIdtf) {
      ctx.warnings.push(
        `Element "${el.id}": cannot rename protected/reused KB keynode "${protectedIdtf}" to "${desiredIdtf}"`,
      );
    }
    return;
  }
  if (ctx.verifiedExistingSystemIdtfIds.has(el.id)) return;

  if (prevSys !== undefined && prevSys.idtf !== desiredIdtf) {
    addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevSys.nrelArcAddr);
    addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevSys.commonArcAddr);
    addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, prevSys.linkAddr);
    ctx.pending.removedSystemIdtfs.push(el.id);
    // Defer `keynodes.invalidate` until after `deleteElements(staleAux)` commits (C5)!
    ctx.pending.invalidatedSystemIdtfs.push(prevSys.idtf);
  }

  if (desiredIdtf.length === 0) return;
  if (
    prevSys !== undefined &&
    prevSys.idtf === desiredIdtf &&
    !ctx.ledger.isErased(prevSys.linkAddr) &&
    targetRef.type === 'addr'
  ) {
    return;
  }

  const occupiedOwner = ctx.occupiedServerSystemIdtfs.get(desiredIdtf);
  if (occupiedOwner !== undefined) {
    ctx.warnings.push(
      `Element "${el.id}": systemIdtf "${desiredIdtf}" already belongs to existing KB addr ${occupiedOwner}; skipped duplicate nrel_system_identifier`,
    );
    return;
  }

  if (ctx.claimedSystemIdtfsInTx.has(desiredIdtf)) {
    ctx.warnings.push(
      `Element "${el.id}": duplicate systemIdtf "${desiredIdtf}" in push batch; skipped duplicate link`,
    );
    return;
  }
  ctx.claimedSystemIdtfsInTx.add(desiredIdtf);

  const nrelSysAddr = ctx.resolvedKeynodes.get('nrel_system_identifier') ?? 0;
  if (nrelSysAddr <= 0) return;

  const linkRef = ctx.builder.pushItem({
    el: 'link',
    type: ScType.ConstNodeLink,
    content: desiredIdtf,
    contentType: 'string',
  });
  const commonArcRef = ctx.builder.pushItem({
    el: 'edge',
    type: ScType.ConstCommonArc,
    src: targetRef,
    trg: { type: 'ref', value: linkRef },
  });
  const nrelArcRef = ctx.builder.pushItem({
    el: 'edge',
    type: ScType.ConstPermPosArc,
    src: { type: 'addr', value: nrelSysAddr },
    trg: { type: 'ref', value: commonArcRef },
  });
  ctx.builder.bindings.push({
    kind: 'systemIdtf',
    elementId: el.id,
    idtf: desiredIdtf,
    linkRef,
    commonArcRef,
    nrelArcRef,
  });
}

function planMainIdtfSync(
  el: SemanticElementProjection,
  targetRef: ScConnectorEndpointRef,
  isFresh: boolean,
  isRecreated: boolean,
  ctx: AuxSyncContext,
): void {
  const prevRecords = isRecreated ? new Map() : ctx.ledger.getMainIdtfRecordsForElement(el.id);
  const prevSharedRecords = isRecreated ? new Map() : ctx.ledger.getSharedMainIdtfRecordsForElement(el.id);
  const desiredEntries = new Map<string, string>();
  for (const [lang, text] of Object.entries(el.mainIdtfs)) {
    if (text.length === 0) continue;
    if (!isValidWireSystemIdtf(lang) || !isSafeRecordKey(lang)) {
      ctx.warnings.push(`Element "${el.id}": skipped invalid mainIdtf language "${lang}"`);
      continue;
    }
    desiredEntries.set(lang, text);
  }

  for (const [prevLang, rec] of prevRecords) {
    if (!desiredEntries.has(prevLang)) {
      if (!ctx.deadMainIdtfKeys.has(mainIdtfCheckKey(el.id, prevLang))) {
        addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, rec.nrelArcAddr);
        addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, rec.langArcAddr);
        addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, rec.commonArcAddr);
        addLiveAuxToDelete(ctx.staleAuxToDelete, ctx.ledger, rec.linkAddr);
      }
      ctx.pending.removedMainIdtfs.push({ elementId: el.id, lang: prevLang });
    }
  }

  // Detach any shared `mainIdtf` commonArc whenever ANY language on it was removed or edited,
  // then re-emit dedicated 4-tuples for all surviving languages on that commonArc (M14).
  const detachedSharedCommonArcs = new Set<ScAddr>();
  for (const [prevLang, sharedRec] of prevSharedRecords) {
    const nextText = desiredEntries.get(prevLang);
    if (nextText === undefined || nextText !== sharedRec.text) {
      detachedSharedCommonArcs.add(sharedRec.commonArcAddr);
    }
  }
  for (const [prevLang, sharedRec] of prevSharedRecords) {
    if (detachedSharedCommonArcs.has(sharedRec.commonArcAddr)) {
      detachSharedMainIdtf(el.id, prevLang, sharedRec, ctx);
    }
  }

  for (const [lang, text] of desiredEntries) {
    const prevRec = prevRecords.get(lang);
    const isLinkDead = ctx.deadMainIdtfKeys.has(mainIdtfCheckKey(el.id, lang));
    if (
      !isFresh &&
      prevRec !== undefined &&
      prevRec.linkAddr > 0 &&
      !ctx.ledger.isErased(prevRec.linkAddr) &&
      !isLinkDead
    ) {
      if (prevRec.text !== text) {
        ctx.linkUpdates.push({ addr: prevRec.linkAddr, type: 'string', data: text });
        ctx.pending.updatedMainIdtfs.push({ elementId: el.id, lang, text });
      }
      continue;
    }
    if (!isFresh && prevRec !== undefined && isLinkDead) {
      ctx.pending.removedMainIdtfs.push({ elementId: el.id, lang });
    }

    // Shared `mainIdtf` links: unchanged on intact commonArc = no-op; detached = emit fresh dedicated 4-tuple (M14).
    const sharedRec = prevSharedRecords.get(lang);
    if (
      !isFresh &&
      prevRec === undefined &&
      sharedRec !== undefined &&
      sharedRec.text === text &&
      !detachedSharedCommonArcs.has(sharedRec.commonArcAddr)
    ) {
      continue;
    }

    const nrelMainAddr = ctx.resolvedKeynodes.get('nrel_main_idtf') ?? 0;
    const langAddr = ctx.resolvedKeynodes.get(lang) ?? 0;
    if (nrelMainAddr <= 0 || langAddr <= 0) continue;

    const linkRef = ctx.builder.pushItem({
      el: 'link',
      type: ScType.ConstNodeLink,
      content: text,
      contentType: 'string',
    });
    const commonArcRef = ctx.builder.pushItem({
      el: 'edge',
      type: ScType.ConstCommonArc,
      src: targetRef,
      trg: { type: 'ref', value: linkRef },
    });
    const nrelArcRef = ctx.builder.pushItem({
      el: 'edge',
      type: ScType.ConstPermPosArc,
      src: { type: 'addr', value: nrelMainAddr },
      trg: { type: 'ref', value: commonArcRef },
    });
    const langArcRef = ctx.builder.pushItem({
      el: 'edge',
      type: ScType.ConstPermPosArc,
      src: { type: 'addr', value: langAddr },
      trg: { type: 'ref', value: linkRef },
    });
    ctx.builder.bindings.push({
      kind: 'mainIdtf',
      elementId: el.id,
      lang,
      text,
      linkRef,
      commonArcRef,
      nrelArcRef,
      langArcRef,
    });
  }
}
