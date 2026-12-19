/*
 * Keynode reuse, existing `systemIdtf` verification, server conflict detection, and batch
 * `systemIdtf` claim helpers for `GraphPusher`. Keeps read-only `findKeynodes` logic cohesive.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, SemanticElementProjection } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type { AuxAddrLedger, ReusedKeynodeRecord } from './auxAddrLedger.ts';
import { NREL_FORMAT_IDTF, resolveFormatIdtfForContent } from './contentCodec.ts';
import { isSafeRecordKey } from './graphPullHydration.ts';
import { isLinkProjection, type GraphPushOptions, type ScGraphPushPort } from './graphPushHelpers.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import type { KeynodeResolveSpec } from './types.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';

/** Composite key `(elementId, lang)` used to flag externally vanished `mainIdtf` links (C6). */
export function mainIdtfCheckKey(elementId: string, lang: string): string {
  return `${elementId}\0${lang}`;
}

/** Collects all unique auxiliary keynodes needed for a push batch (`workspace`, `nrel_*`, `lang_*`, `format_*`). */
export function collectRequiredPushKeynodes(
  ledger: AuxAddrLedger,
  workspaceIdtf: string,
  elementsToProcess: ReadonlySet<string>,
  newElementIds: ReadonlySet<string>,
  recreateIds: ReadonlySet<string>,
  reusedSystemIdtfIds: ReadonlySet<string>,
  verifiedExistingSystemIdtfIds: ReadonlySet<string>,
  occupiedServerSystemIdtfs: ReadonlyMap<string, ScAddr>,
  deadMainIdtfKeys: ReadonlySet<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
): KeynodeResolveSpec[] {
  const specs: KeynodeResolveSpec[] = [];
  const seen = new Set<string>();
  const addSpec = (idtf: string, elType: ScType): void => {
    if (idtf.length === 0 || seen.has(idtf)) return;
    seen.add(idtf);
    specs.push({ idtf, elType });
  };

  if (workspaceIdtf.length > 0 && isValidWireSystemIdtf(workspaceIdtf)) {
    addSpec(workspaceIdtf, ScType.ConstNodeStructure);
  }

  for (const id of elementsToProcess) {
    const el = elements.get(id);
    if (el === undefined) continue;
    const isRecreated = recreateIds.has(id);

    if (
      el.systemIdtf.length > 0 &&
      isValidWireSystemIdtf(el.systemIdtf) &&
      !reusedSystemIdtfIds.has(id) &&
      !verifiedExistingSystemIdtfIds.has(id) &&
      !occupiedServerSystemIdtfs.has(el.systemIdtf)
    ) {
      const prevSys = isRecreated ? undefined : ledger.getSystemIdtfRecord(id);
      if (newElementIds.has(id) || prevSys === undefined || prevSys.idtf !== el.systemIdtf) {
        addSpec('nrel_system_identifier', ScType.ConstNodeNonRole);
      }
    }

    const prevSharedMap = isRecreated ? undefined : ledger.getSharedMainIdtfRecordsForElement(id);
    const detachedSharedCommonArcs = new Set<ScAddr>();
    if (prevSharedMap !== undefined && prevSharedMap.size > 0 && !newElementIds.has(id)) {
      for (const [prevLang, sharedRec] of prevSharedMap) {
        const nextText = el.mainIdtfs[prevLang];
        if (nextText === undefined || nextText.length === 0 || nextText !== sharedRec.text) {
          detachedSharedCommonArcs.add(sharedRec.commonArcAddr);
        }
      }
    }

    for (const [lang, text] of Object.entries(el.mainIdtfs)) {
      if (text.length === 0 || !isValidWireSystemIdtf(lang) || !isSafeRecordKey(lang)) continue;
      const prevMain = isRecreated ? undefined : ledger.getMainIdtfRecord(id, lang);
      const prevShared = prevSharedMap?.get(lang);
      if (
        prevMain === undefined &&
        prevShared !== undefined &&
        prevShared.text === text &&
        !detachedSharedCommonArcs.has(prevShared.commonArcAddr) &&
        !newElementIds.has(id)
      ) {
        continue;
      }
      if (
        newElementIds.has(id) ||
        prevMain === undefined ||
        ledger.isErased(prevMain.linkAddr) ||
        deadMainIdtfKeys.has(mainIdtfCheckKey(id, lang))
      ) {
        addSpec('nrel_main_idtf', ScType.ConstNodeNonRole);
        addSpec(lang, ScType.ConstNodeClass);
      }
    }

    if (isLinkProjection(el)) {
      const fmt = resolveFormatIdtfForContent(el.content);
      if (fmt !== undefined) {
        const prevFmt = isRecreated ? undefined : ledger.getFormatRecord(id);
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

/**
 * Verifies existing bound elements that carry a `systemIdtf` but have no ledger record
 * (e.g. pushed with an empty ledger) so `GraphPusher` does not create duplicate `nrel_system_identifier` triples.
 */
export async function verifyExistingSystemIdtfs(
  keynodes: KeynodeCache,
  ledger: AuxAddrLedger,
  elementsToProcess: ReadonlySet<string>,
  newElementIds: ReadonlySet<string>,
  reusedSystemIdtfIds: ReadonlySet<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  liveAddrById: ReadonlyMap<string, ScAddr>,
  options: GraphPushOptions | undefined,
): Promise<Set<string>> {
  const verified = new Set<string>();
  const toCheck: Array<{ readonly id: string; readonly addr: ScAddr; readonly idtf: string }> = [];
  for (const id of elementsToProcess) {
    if (newElementIds.has(id) || reusedSystemIdtfIds.has(id)) continue;
    const el = elements.get(id);
    const addr = liveAddrById.get(id);
    if (
      el === undefined ||
      addr === undefined ||
      el.systemIdtf.length === 0 ||
      !isValidWireSystemIdtf(el.systemIdtf) ||
      ledger.getSystemIdtfRecord(id) !== undefined
    ) {
      continue;
    }
    toCheck.push({ id, addr, idtf: el.systemIdtf });
  }
  if (toCheck.length === 0) return verified;
  const found = await keynodes.findKeynodes(
    toCheck.map((item) => item.idtf),
    options,
  );
  for (const item of toCheck) {
    if (found.get(item.idtf) === item.addr) verified.add(item.id);
  }
  return verified;
}

/**
 * Reuses pre-existing KB keynodes for brand-new (non-recreated) non-link nodes/contours via
 * read-only `findKeynodes`, excluding addresses/identifiers scheduled for deletion in the same tx.
 */
export async function reuseExistingSystemKeynodes(
  client: ScGraphPushPort,
  keynodes: KeynodeCache,
  ledger: AuxAddrLedger,
  brandNewElementIds: ReadonlySet<string>,
  newElementIds: Set<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  liveAddrById: Map<string, ScAddr>,
  liveTypeById: Map<string, ScType>,
  normalizedTypeById: ReadonlyMap<string, number>,
  assignedAddrs: Map<string, ScAddr>,
  stagedReusedKeynodes: Array<{ readonly elementId: string; readonly record: ReusedKeynodeRecord }>,
  excludedAddrs: ReadonlySet<ScAddr>,
  excludedIdtfs: ReadonlySet<string>,
  warnings: string[],
  options: GraphPushOptions | undefined,
): Promise<Set<string>> {
  const reused = new Set<string>();
  const idtfLookup: string[] = [];
  for (const id of brandNewElementIds) {
    const el = elements.get(id)!;
    if (
      el.kind !== 'pair' &&
      !isLinkProjection(el) &&
      el.systemIdtf.length > 0 &&
      isValidWireSystemIdtf(el.systemIdtf) &&
      !excludedIdtfs.has(el.systemIdtf)
    ) {
      idtfLookup.push(el.systemIdtf);
    }
  }
  if (idtfLookup.length === 0) return reused;

  const foundByIdtf = await keynodes.findKeynodes(idtfLookup, options);
  const candidates: Array<{ readonly id: string; readonly addr: ScAddr; readonly idtf: string }> = [];
  const claimedAddrs = new Set<ScAddr>(liveAddrById.values());

  for (const id of brandNewElementIds) {
    const el = elements.get(id)!;
    if (el.kind === 'pair' || isLinkProjection(el) || el.systemIdtf.length === 0 || excludedIdtfs.has(el.systemIdtf)) {
      continue;
    }
    const foundAddr = foundByIdtf.get(el.systemIdtf) ?? 0;
    if (foundAddr > 0 && !excludedAddrs.has(foundAddr) && !claimedAddrs.has(foundAddr)) {
      claimedAddrs.add(foundAddr);
      candidates.push({ id, addr: foundAddr, idtf: el.systemIdtf });
    }
  }

  if (candidates.length === 0) return reused;
  const reusedTypes = await client.checkElements(
    candidates.map((c) => c.addr),
    options,
  );
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i]!;
    const liveType = reusedTypes[i]!;
    if (liveType.value === 0) {
      keynodes.invalidate(item.idtf);
      continue;
    }
    ledger.unmarkErased(item.addr);
    newElementIds.delete(item.id);
    reused.add(item.id);
    liveAddrById.set(item.id, item.addr);
    liveTypeById.set(item.id, liveType);
    assignedAddrs.set(item.id, item.addr);
    const desiredType = normalizedTypeById.get(item.id);
    stagedReusedKeynodes.push({
      elementId: item.id,
      record: {
        addr: item.addr,
        idtf: item.idtf,
        desiredType: desiredType ?? liveType.value,
        liveType: liveType.value,
      },
    });
    if (desiredType !== undefined && liveType.value !== desiredType) {
      warnings.push(
        `Reused existing keynode "${item.idtf}" (addr ${item.addr}) with live ScType 0x${liveType.value.toString(16)} instead of 0x${desiredType.toString(16)}`,
      );
    }
  }
  return reused;
}

/**
 * Checks read-only via `findKeynodes` whether any newly assigned or renamed `systemIdtf`
 * (including on links, pairs, and renames) is already occupied by another live element in `sc-memory` (C9).
 */
export async function findOccupiedServerSystemIdtfs(
  keynodes: KeynodeCache,
  ledger: AuxAddrLedger,
  elementsToProcess: ReadonlySet<string>,
  newElementIds: ReadonlySet<string>,
  recreateIds: ReadonlySet<string>,
  reusedSystemIdtfIds: ReadonlySet<string>,
  verifiedExistingSystemIdtfIds: Set<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  liveAddrById: ReadonlyMap<string, ScAddr>,
  excludedAddrs: ReadonlySet<ScAddr>,
  excludedIdtfs: ReadonlySet<string>,
  options: GraphPushOptions | undefined,
): Promise<Map<string, ScAddr>> {
  const occupied = new Map<string, ScAddr>();
  const toCheck: Array<{ readonly id: string; readonly idtf: string }> = [];
  const uniqueIdtfs = new Set<string>();

  for (const id of elementsToProcess) {
    if (reusedSystemIdtfIds.has(id) || verifiedExistingSystemIdtfIds.has(id)) continue;
    const el = elements.get(id);
    if (el === undefined || el.systemIdtf.length === 0 || !isValidWireSystemIdtf(el.systemIdtf)) continue;
    if (excludedIdtfs.has(el.systemIdtf)) continue;
    const isRecreated = recreateIds.has(id);
    const prevSys = isRecreated ? undefined : ledger.getSystemIdtfRecord(id);
    const needsCreate =
      newElementIds.has(id) ||
      prevSys === undefined ||
      prevSys.idtf !== el.systemIdtf ||
      ledger.isErased(prevSys.linkAddr);
    if (!needsCreate) continue;
    toCheck.push({ id, idtf: el.systemIdtf });
    uniqueIdtfs.add(el.systemIdtf);
  }

  if (uniqueIdtfs.size === 0) return occupied;
  const found = await keynodes.findKeynodes([...uniqueIdtfs], options);
  for (const { id, idtf } of toCheck) {
    const ownerAddr = found.get(idtf) ?? 0;
    if (ownerAddr <= 0 || excludedAddrs.has(ownerAddr)) continue;
    const selfAddr = liveAddrById.get(id);
    if (selfAddr !== undefined && selfAddr === ownerAddr) {
      verifiedExistingSystemIdtfIds.add(id);
    } else {
      occupied.set(idtf, ownerAddr);
    }
  }
  return occupied;
}

/** Pre-seeds claimed `systemIdtf`s with reused and surviving bound elements so duplicates cannot create extra links. */
export function buildClaimedSystemIdtfSet(
  elements: ReadonlyMap<string, SemanticElementProjection>,
  deletedIdSet: ReadonlySet<string>,
  newElementIds: ReadonlySet<string>,
  recreateIds: ReadonlySet<string>,
  reusedSystemIdtfIds: ReadonlySet<string>,
  verifiedExistingSystemIdtfIds: ReadonlySet<string>,
  ledger: AuxAddrLedger,
): Set<string> {
  const claimed = new Set<string>();
  for (const id of reusedSystemIdtfIds) {
    const idtf = elements.get(id)?.systemIdtf;
    if (idtf !== undefined && idtf.length > 0) claimed.add(idtf);
  }
  for (const [id, el] of elements) {
    if (deletedIdSet.has(id) || newElementIds.has(id) || recreateIds.has(id) || el.systemIdtf.length === 0) continue;
    const prevSys = ledger.getSystemIdtfRecord(id);
    if ((prevSys !== undefined && prevSys.idtf === el.systemIdtf) || verifiedExistingSystemIdtfIds.has(id)) {
      claimed.add(el.systemIdtf);
    }
  }
  return claimed;
}
