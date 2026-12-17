/*
 * Keynode reuse, existing `systemIdtf` verification, and batch `systemIdtf` claim helpers
 * for `GraphPusher`. Keeps read-only `findKeynodes` logic isolated and cohesive.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { isValidSystemIdtf } from '../core/model.ts';
import type { ScAddr, SemanticElementProjection } from '../core/ostisBoundary.ts';
import type { ScType } from '../core/scType.ts';
import type { AuxAddrLedger, ReusedKeynodeRecord } from './auxAddrLedger.ts';
import { isLinkProjection, type GraphPushOptions, type ScGraphPushPort } from './graphPushHelpers.ts';
import type { KeynodeCache } from './keynodeCache.ts';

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
      !isValidSystemIdtf(el.systemIdtf) ||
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
 * read-only `findKeynodes`, staging `ReusedKeynodeRecord`s for post-commit ledger updates.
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
  warnings: string[],
  options: GraphPushOptions | undefined,
): Promise<Set<string>> {
  const reused = new Set<string>();
  const idtfLookup: string[] = [];
  for (const id of brandNewElementIds) {
    const el = elements.get(id)!;
    if (el.kind !== 'pair' && !isLinkProjection(el) && el.systemIdtf.length > 0 && isValidSystemIdtf(el.systemIdtf)) {
      idtfLookup.push(el.systemIdtf);
    }
  }
  if (idtfLookup.length === 0) return reused;

  const foundByIdtf = await keynodes.findKeynodes(idtfLookup, options);
  const candidates: Array<{ readonly id: string; readonly addr: ScAddr; readonly idtf: string }> = [];
  const claimedAddrs = new Set<ScAddr>(liveAddrById.values());

  for (const id of brandNewElementIds) {
    const el = elements.get(id)!;
    if (el.kind === 'pair' || isLinkProjection(el) || el.systemIdtf.length === 0) continue;
    const foundAddr = foundByIdtf.get(el.systemIdtf) ?? 0;
    if (foundAddr > 0 && !ledger.isErased(foundAddr) && !claimedAddrs.has(foundAddr)) {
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
    if (liveType.value === 0) continue;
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

/** Pre-seeds claimed `systemIdtf`s with reused and surviving bound elements so duplicates cannot create extra links. */
export function buildClaimedSystemIdtfSet(
  elements: ReadonlyMap<string, SemanticElementProjection>,
  deletedIdSet: ReadonlySet<string>,
  newElementIds: ReadonlySet<string>,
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
    if (deletedIdSet.has(id) || newElementIds.has(id) || el.systemIdtf.length === 0) continue;
    const prevSys = ledger.getSystemIdtfRecord(id);
    if ((prevSys !== undefined && prevSys.idtf === el.systemIdtf) || verifiedExistingSystemIdtfIds.has(id)) {
      claimed.add(el.systemIdtf);
    }
  }
  return claimed;
}
