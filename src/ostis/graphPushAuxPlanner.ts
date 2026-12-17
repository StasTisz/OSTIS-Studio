/*
 * Auxiliary element reconciliation planners and staged ledger commit for `GraphPusher`:
 * handles `nrel_system_identifier`, `nrel_main_idtf`, `nrel_format`, contour membership arcs,
 * and `ostis_studio_workspace` membership arcs cleanly outside the main transaction orchestrator.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { NO_PARENT } from '../core/document.ts';
import { isValidSystemIdtf } from '../core/model.ts';
import type { ScAddr, SemanticDocumentProjection, SemanticElementProjection } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import {
  encodeScgContentForWire,
  NREL_FORMAT_IDTF,
  resolveFormatIdtfForContent,
  wireLinkContentChanged,
} from './contentCodec.ts';
import { isSafeRecordKey } from './graphPullHydration.ts';
import { isLinkProjection, type PendingLedgerState, type ScCreateBatchBuilder } from './graphPushHelpers.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import type { KeynodeResolveSpec, ScConnectorEndpointRef, ScSetLinkContentItem } from './types.ts';

/** Shared context passed into `planElementAuxSync`. */
export interface AuxSyncContext {
  readonly ledger: AuxAddrLedger;
  readonly keynodes: KeynodeCache;
  readonly workspaceIdtf: string;
  readonly workspaceAddr: ScAddr;
  readonly resolvedKeynodes: ReadonlyMap<string, ScAddr>;
  readonly liveAddrById: ReadonlyMap<string, ScAddr>;
  readonly previousProjection?: SemanticDocumentProjection;
  readonly newElementIds: ReadonlySet<string>;
  readonly reusedSystemIdtfIds: ReadonlySet<string>;
  readonly verifiedExistingSystemIdtfIds: ReadonlySet<string>;
  readonly recreateIds: ReadonlySet<string>;
  readonly desiredContoursByMember: ReadonlyMap<string, ReadonlySet<string>>;
  readonly builder: ScCreateBatchBuilder;
  readonly linkUpdates: ScSetLinkContentItem[];
  readonly staleAuxToDelete: Set<ScAddr>;
  readonly pending: PendingLedgerState;
  readonly claimedSystemIdtfsInTx: Set<string>;
  readonly warnings: string[];
}

function addPositive(set: Set<ScAddr>, addr: ScAddr | undefined): void {
  if (addr !== undefined && Number.isInteger(addr) && addr > 0) set.add(addr);
}

/** Collects all unique auxiliary keynodes needed for a push batch (`workspace`, `nrel_*`, `lang_*`, `format_*`). */
export function collectRequiredPushKeynodes(
  ledger: AuxAddrLedger,
  workspaceIdtf: string,
  elementsToProcess: ReadonlySet<string>,
  newElementIds: ReadonlySet<string>,
  reusedSystemIdtfIds: ReadonlySet<string>,
  verifiedExistingSystemIdtfIds: ReadonlySet<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
): KeynodeResolveSpec[] {
  const specs: KeynodeResolveSpec[] = [];
  const seen = new Set<string>();
  const addSpec = (idtf: string, elType: ScType): void => {
    if (idtf.length === 0 || seen.has(idtf)) return;
    seen.add(idtf);
    specs.push({ idtf, elType });
  };

  if (workspaceIdtf.length > 0 && isValidSystemIdtf(workspaceIdtf)) {
    addSpec(workspaceIdtf, ScType.ConstNodeStructure);
  }

  for (const id of elementsToProcess) {
    const el = elements.get(id);
    if (el === undefined) continue;

    if (
      el.systemIdtf.length > 0 &&
      isValidSystemIdtf(el.systemIdtf) &&
      !reusedSystemIdtfIds.has(id) &&
      !verifiedExistingSystemIdtfIds.has(id)
    ) {
      const prevSys = ledger.getSystemIdtfRecord(id);
      if (newElementIds.has(id) || prevSys === undefined || prevSys.idtf !== el.systemIdtf) {
        addSpec('nrel_system_identifier', ScType.ConstNodeNonRole);
      }
    }

    for (const [lang, text] of Object.entries(el.mainIdtfs)) {
      if (text.length === 0 || !isValidSystemIdtf(lang) || !isSafeRecordKey(lang)) continue;
      const prevMain = ledger.getMainIdtfRecord(id, lang);
      if (newElementIds.has(id) || prevMain === undefined || ledger.isErased(prevMain.linkAddr)) {
        addSpec('nrel_main_idtf', ScType.ConstNodeNonRole);
        addSpec(lang, ScType.ConstNodeClass);
      }
    }

    if (isLinkProjection(el)) {
      const fmt = resolveFormatIdtfForContent(el.content);
      if (fmt !== undefined) {
        const prevFmt = ledger.getFormatRecord(id);
        if (
          newElementIds.has(id) ||
          prevFmt === undefined ||
          prevFmt.formatIdtf !== fmt ||
          ledger.isErased(prevFmt.commonArcAddr)
        ) {
          addSpec(NREL_FORMAT_IDTF, ScType.ConstNodeNonRole);
          addSpec(fmt, ScType.ConstNodeClass);
        }
      }
    }
  }

  return specs;
}

/** Plans link content, `nrel_format`, `nrel_system_identifier`, `nrel_main_idtf`, contour & workspace arcs for one element. */
export function planElementAuxSync(
  el: SemanticElementProjection,
  targetRef: ScConnectorEndpointRef,
  ctx: AuxSyncContext,
): void {
  const id = el.id;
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
    const prevFmt = ctx.ledger.getFormatRecord(id);
    const prevFmtAlive = prevFmt !== undefined && !ctx.ledger.isErased(prevFmt.commonArcAddr);
    if (prevFmt !== undefined && (!prevFmtAlive || prevFmt.formatIdtf !== desiredFormat)) {
      if (prevFmtAlive) {
        addPositive(ctx.staleAuxToDelete, prevFmt.nrelArcAddr);
        addPositive(ctx.staleAuxToDelete, prevFmt.commonArcAddr);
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
  planSystemIdtfSync(el, targetRef, isReused, ctx);

  // 4. `nrel_main_idtf`
  planMainIdtfSync(el, targetRef, isFresh, ctx);

  // 5. Contour membership arcs (including `memberContourIds` clones & pair endpoints in contours)
  const desiredContours = ctx.desiredContoursByMember.get(id) ?? new Set<string>();
  const prevContours = ctx.ledger.getContourMembershipsForMember(id);
  for (const [prevContourId, rec] of prevContours) {
    const expectedContourAddr = ctx.liveAddrById.get(prevContourId);
    if (
      !desiredContours.has(prevContourId) ||
      ctx.recreateIds.has(prevContourId) ||
      (existingAddr !== undefined && rec.memberAddr !== existingAddr) ||
      (expectedContourAddr !== undefined && rec.contourAddr !== expectedContourAddr)
    ) {
      addPositive(ctx.staleAuxToDelete, rec.arcAddr);
      ctx.pending.removedContourArcs.push({ contourId: prevContourId, memberId: id });
    }
  }
  for (const contourId of desiredContours) {
    const contourRef = ctx.builder.resolveEndpoint(contourId, ctx.liveAddrById);
    if (contourRef === undefined) continue;
    const prevRec = ctx.ledger.getContourMembershipArc(contourId, id);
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
    const prevWs = ctx.ledger.getWorkspaceMembershipArc(ctx.workspaceIdtf, id);
    if (!isTopLevel && prevWs !== undefined) {
      addPositive(ctx.staleAuxToDelete, prevWs.arcAddr);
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
          addPositive(ctx.staleAuxToDelete, prevWs.arcAddr);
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
  ctx: AuxSyncContext,
): void {
  const prevSys = ctx.ledger.getSystemIdtfRecord(el.id);
  const desiredIdtf = el.systemIdtf;

  if (desiredIdtf.length > 0 && !isValidSystemIdtf(desiredIdtf)) {
    ctx.warnings.push(`Element "${el.id}": skipped invalid systemIdtf "${desiredIdtf}"`);
    return;
  }
  if (isReused || ctx.verifiedExistingSystemIdtfIds.has(el.id)) return;

  if (prevSys !== undefined && prevSys.idtf !== desiredIdtf) {
    addPositive(ctx.staleAuxToDelete, prevSys.nrelArcAddr);
    addPositive(ctx.staleAuxToDelete, prevSys.commonArcAddr);
    addPositive(ctx.staleAuxToDelete, prevSys.linkAddr);
    ctx.pending.removedSystemIdtfs.push(el.id);
    ctx.keynodes.invalidate(prevSys.idtf);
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
  ctx: AuxSyncContext,
): void {
  const prevRecords = ctx.ledger.getMainIdtfRecordsForElement(el.id);
  const desiredEntries = new Map<string, string>();
  for (const [lang, text] of Object.entries(el.mainIdtfs)) {
    if (text.length === 0) continue;
    if (!isValidSystemIdtf(lang) || !isSafeRecordKey(lang)) {
      ctx.warnings.push(`Element "${el.id}": skipped invalid mainIdtf language "${lang}"`);
      continue;
    }
    desiredEntries.set(lang, text);
  }

  for (const [prevLang, rec] of prevRecords) {
    if (!desiredEntries.has(prevLang)) {
      addPositive(ctx.staleAuxToDelete, rec.nrelArcAddr);
      addPositive(ctx.staleAuxToDelete, rec.langArcAddr);
      addPositive(ctx.staleAuxToDelete, rec.commonArcAddr);
      addPositive(ctx.staleAuxToDelete, rec.linkAddr);
      ctx.pending.removedMainIdtfs.push({ elementId: el.id, lang: prevLang });
    }
  }

  for (const [lang, text] of desiredEntries) {
    const prevRec = prevRecords.get(lang);
    if (!isFresh && prevRec !== undefined && prevRec.linkAddr > 0 && !ctx.ledger.isErased(prevRec.linkAddr)) {
      if (prevRec.text !== text) {
        ctx.linkUpdates.push({ addr: prevRec.linkAddr, type: 'string', data: text });
        ctx.pending.updatedMainIdtfs.push({ elementId: el.id, lang, text });
      }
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
