/*
 * Pure projection assembly helpers for `GraphPuller`:
 * resolves cycle-safe contour hierarchies (`parentId` + `memberContourIds`), filters dangling
 * connectors, populates `AuxAddrLedger`, and produces `SemanticDocumentProjection` + `ScMemoryDelta`.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { NO_PARENT } from '../core/document.ts';
import { isValidSystemIdtf } from '../core/model.ts';
import type {
  ScAddr,
  ScMemoryDelta,
  SemanticDocumentProjection,
  SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import { CONTOUR_SC_TYPE, type ScType } from '../core/types.ts';
import type {
  AuxAddrLedger,
  FormatAuxRecord,
  MainIdtfAuxRecord,
  MembershipArcRecord,
  SharedMainIdtfAuxRecord,
  SystemIdtfAuxRecord,
} from './auxAddrLedger.ts';
import { decodeWireLinkContent } from './contentCodec.ts';
import { foldInternalAuxiliaryTriples } from './graphPullFolding.ts';
import { isSafeRecordKey } from './graphPullHydration.ts';
import { isCoreSystemKeynodeIdtf } from './keynodeConstants.ts';
import type { ScLinkContentValue, ScRpcCallOptions, ScTemplateMatch } from './types.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';

/** Single knowledge-base search hit returned by `GraphPuller.searchByText`. */
export interface KbSearchHit {
  readonly addr: ScAddr;
  readonly scType: number;
  readonly systemIdtf: string;
  readonly mainIdtfs: Readonly<Record<string, string>>;
  readonly matchSource: 'system_idtf' | 'main_idtf' | 'both';
}

/** Options for `GraphPuller.searchByText`. */
export interface KbSearchOptions extends ScRpcCallOptions {
  /** Maximum number of search hits returned (default `25`). */
  readonly limit?: number;
  /** Languages hydrated for result labels (default `['lang_ru', 'lang_en']`). */
  readonly languages?: readonly string[];
}

/** Options controlling structure, neighborhood, address-batch, and template pulls. */
export interface PullOptions extends ScRpcCallOptions {
  /** Maximum elements pulled in `pullStructure` (default `1000`). */
  readonly maxElements?: number;
  /** Maximum connectors pulled in neighborhood/template modes (default `100`). */
  readonly maxEdges?: number;
  /** Recursively pull nested `sc_node_structure` contours inside a pulled structure (default `true`). */
  readonly includeNestedContours?: boolean;
  /** Maximum nested contour depth (default `3`). */
  readonly maxDepth?: number;
  /** Languages hydrated for `nrel_main_idtf` (default `['lang_ru', 'lang_en']`). */
  readonly languages?: readonly string[];
  /** Fold clean `X => nrel_main_idtf: [Text] (* <- lang_*;; *)` subgraphs into `mainIdtfs` (default `true`). */
  readonly foldMainIdtf?: boolean;
  /** Keep the pulled root structure itself as a contour container on canvas (default `false`). */
  readonly includeRootAsContour?: boolean;
  /** Optional `workspaceIdtf` to record root membership arcs in `ledger`. */
  readonly workspaceIdtf?: string;
  /** Optional `ScAddr -> localId` index so already-loaded elements keep their local IDs. */
  readonly existingIdByAddr?: ReadonlyMap<ScAddr, string>;
  /** Optional `AuxAddrLedger` populated with observed auxiliary addresses. */
  readonly ledger?: AuxAddrLedger;
  /** Expand any `ConstNodeStructure` elements during `hydrateAddrs` to pull nested contour members (default `false`). */
  readonly expandStructures?: boolean;
  /** Optional set of `ScAddr`s to skip during structure expansion (e.g. active root `workspaceAddr`). */
  readonly excludeAddrs?: ReadonlySet<ScAddr>;
}

/** Result returned by `GraphPuller` pull and hydration methods. */
export interface PullResult {
  readonly projection: SemanticDocumentProjection;
  readonly delta: ScMemoryDelta;
  readonly rootAddr: ScAddr;
  readonly truncated: boolean;
  readonly totalEdgeCount?: number;
  readonly rootMembershipArcByAddr?: ReadonlyMap<ScAddr, ScAddr>;
  readonly warnings: readonly string[];
}

/** Result returned by `GraphPuller.searchByTemplate` combining raw matches and hydrated graph. */
export interface TemplatePullResult extends PullResult {
  readonly matches: readonly ScTemplateMatch[];
}

/** Raw hydrated `sc-memory` element collected by `GraphPuller` before folding and projection. */
export interface RawPulledElement {
  readonly addr: ScAddr;
  readonly scType: ScType;
  srcAddr?: ScAddr;
  trgAddr?: ScAddr;
  linkContent?: ScLinkContentValue;
  systemIdtf?: string;
  systemIdtfRecord?: SystemIdtfAuxRecord;
  readonly mainIdtfs: Map<
    string,
    { readonly text: string; readonly record?: MainIdtfAuxRecord; readonly sharedRecord?: SharedMainIdtfAuxRecord }
  >;
  formatIdtf?: string;
  formatRecord?: FormatAuxRecord;
  /** Contours (`sc_node_structure`) directly containing this element via `contour -> element`. */
  readonly memberOfContours: Map<ScAddr, ScAddr>;
  /** Direct membership arc from the pulled root workspace/structure, when applicable. */
  rootMembershipArcAddr?: ScAddr;
  isRootMember: boolean;
}

/** Well-known service keynode addresses resolved read-only during a pull operation. */
export interface PullServiceKeynodes {
  readonly nrelMainIdtfAddr: ScAddr;
  readonly nrelSystemIdtfAddr: ScAddr;
  readonly nrelFormatAddr: ScAddr;
  readonly langIdtfByAddr: ReadonlyMap<ScAddr, string>;
  readonly formatIdtfByAddr: ReadonlyMap<ScAddr, string>;
}

/** Options controlling pure assembly of raw pulled elements into a `SemanticDocumentProjection`. */
export interface AssemblePullOptions {
  readonly rootAddr: ScAddr;
  readonly workspaceIdtf?: string;
  readonly includeRootAsContour?: boolean;
  /** True for full `pullStructure` (allows pruning stale contour/workspace membership arcs from `ledger`). */
  readonly isFullStructurePull?: boolean;
  readonly foldMainIdtf?: boolean;
  readonly existingIdByAddr?: ReadonlyMap<ScAddr, string>;
  readonly ledger?: AuxAddrLedger;
}

/** Pure output of `assemblePulledProjection`. */
export interface AssembledPullProjection {
  readonly projection: SemanticDocumentProjection;
  readonly delta: ScMemoryDelta;
  readonly warnings: readonly string[];
}

function assignStableElementIds(
  survivingAddrs: readonly ScAddr[],
  existingIdByAddr: ReadonlyMap<ScAddr, string> | undefined,
): Map<ScAddr, string> {
  const idByAddr = new Map<ScAddr, string>();
  const usedIds = new Set<string>([NO_PARENT]);

  if (existingIdByAddr !== undefined) {
    for (const addr of survivingAddrs) {
      const existing = existingIdByAddr.get(addr);
      if (existing !== undefined && existing.length > 0 && !usedIds.has(existing)) {
        idByAddr.set(addr, existing);
        usedIds.add(existing);
      }
    }
  }

  for (const addr of survivingAddrs) {
    if (idByAddr.has(addr)) continue;
    let candidate = `sc_${addr}`;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `sc_${addr}_${suffix++}`;
    }
    idByAddr.set(addr, candidate);
    usedIds.add(candidate);
  }

  return idByAddr;
}

/**
 * Purely converts hydrated raw `sc-memory` elements into a clean `SemanticDocumentProjection`,
 * corresponding `ScMemoryDelta`, warnings, and optional `AuxAddrLedger` registrations.
 */
export function assemblePulledProjection(
  rawElements: Map<ScAddr, RawPulledElement>,
  service: PullServiceKeynodes,
  options: AssemblePullOptions,
): AssembledPullProjection {
  const warnings: string[] = [];
  const foldMainIdtf = options.foldMainIdtf !== false;
  const foldedAddrs = foldInternalAuxiliaryTriples(rawElements, service, options.rootAddr, foldMainIdtf);

  const survivingAddrs: ScAddr[] = [];
  for (const addr of rawElements.keys()) {
    if (!foldedAddrs.has(addr)) survivingAddrs.push(addr);
  }
  survivingAddrs.sort((a, b) => a - b);

  // Drop connectors with unresolved endpoints first (iterated to fixed point for pair-on-pair chains).
  const keptSet = new Set<ScAddr>(survivingAddrs);
  let changed = true;
  while (changed) {
    changed = false;
    for (const addr of [...keptSet]) {
      const el = rawElements.get(addr)!;
      if (!el.scType.isConnector()) continue;
      if (
        el.srcAddr === undefined ||
        el.trgAddr === undefined ||
        !keptSet.has(el.srcAddr) ||
        !keptSet.has(el.trgAddr)
      ) {
        keptSet.delete(addr);
        warnings.push(`Dropped pulled connector addr ${addr} with unresolved endpoint`);
        changed = true;
      }
    }
  }

  const finalAddrs = survivingAddrs.filter((addr) => keptSet.has(addr));

  // Classify surviving `ConstNodeStructure` elements with >= 1 surviving non-self member (or requested root) as contours.
  const contourChildCounts = new Map<ScAddr, number>();
  for (const addr of finalAddrs) {
    const el = rawElements.get(addr)!;
    for (const contourAddr of el.memberOfContours.keys()) {
      if (contourAddr === addr || !keptSet.has(contourAddr)) continue;
      contourChildCounts.set(contourAddr, (contourChildCounts.get(contourAddr) ?? 0) + 1);
    }
  }

  const contourAddrs = new Set<ScAddr>();
  for (const addr of finalAddrs) {
    const el = rawElements.get(addr)!;
    // Only constant `sc_node_structure` acts as a semantic contour (preserve `VarNodeStructure` bitmask as a node!).
    if (!el.scType.isStructure() || !el.scType.isConst()) continue;
    const hasChildren = (contourChildCounts.get(addr) ?? 0) > 0;
    if (hasChildren || (options.includeRootAsContour === true && addr === options.rootAddr)) {
      contourAddrs.add(addr);
    }
  }

  const idByAddr = assignStableElementIds(finalAddrs, options.existingIdByAddr);

  // Cycle-safe contour parent assignment: break only the smallest-addr node ON each cycle, never valid children!
  const contourParentAddr = new Map<ScAddr, ScAddr | undefined>();
  for (const cAddr of contourAddrs) {
    const el = rawElements.get(cAddr)!;
    if (el.isRootMember && !options.includeRootAsContour) {
      contourParentAddr.set(cAddr, undefined);
      continue;
    }
    const candidates = [...el.memberOfContours.keys()]
      .filter((p) => p !== cAddr && contourAddrs.has(p))
      .sort((a, b) => a - b);
    contourParentAddr.set(cAddr, candidates[0]);
  }

  for (const cAddr of contourAddrs) {
    const path: ScAddr[] = [cAddr];
    const indexByAddr = new Map<ScAddr, number>([[cAddr, 0]]);
    let cur = contourParentAddr.get(cAddr);
    while (cur !== undefined) {
      const cycleStart = indexByAddr.get(cur);
      if (cycleStart !== undefined) {
        let minAddr = path[cycleStart]!;
        for (let i = cycleStart + 1; i < path.length; i++) {
          if (path[i]! < minAddr) minAddr = path[i]!;
        }
        contourParentAddr.set(minAddr, undefined);
        warnings.push(`Broke cyclic contour membership involving addr ${minAddr}`);
        break;
      }
      indexByAddr.set(cur, path.length);
      path.push(cur);
      cur = contourParentAddr.get(cur);
    }
  }

  const elements = new Map<string, SemanticElementProjection>();
  const canonicalIdByElementId = new Map<string, string>();
  const created: SemanticElementProjection[] = [];
  const updated: SemanticElementProjection[] = [];

  for (const addr of finalAddrs) {
    const el = rawElements.get(addr)!;
    const id = idByAddr.get(addr)!;
    canonicalIdByElementId.set(id, id);

    // Do not duplicate unfolded in-subgraph `nrel_main_idtf`/`nrel_system_identifier`/`nrel_format` triples!
    const mainIdtfs: Record<string, string> = {};
    const foldedMainRecords: Array<{ readonly lang: string; readonly record: MainIdtfAuxRecord }> = [];
    const sharedMainRecords: Array<{ readonly lang: string; readonly record: SharedMainIdtfAuxRecord }> = [];
    for (const [lang, entry] of el.mainIdtfs) {
      if (
        !isValidSystemIdtf(lang) ||
        !isValidWireSystemIdtf(lang) ||
        !isSafeRecordKey(lang) ||
        entry.text.length === 0
      ) {
        continue;
      }
      if (
        entry.record !== undefined &&
        (keptSet.has(entry.record.linkAddr) || keptSet.has(entry.record.commonArcAddr))
      ) {
        continue;
      }
      mainIdtfs[lang] = entry.text;
      if (entry.record !== undefined) foldedMainRecords.push({ lang, record: entry.record });
      else if (entry.sharedRecord !== undefined) sharedMainRecords.push({ lang, record: entry.sharedRecord });
    }

    const sysExposed =
      el.systemIdtfRecord !== undefined &&
      (keptSet.has(el.systemIdtfRecord.linkAddr) || keptSet.has(el.systemIdtfRecord.commonArcAddr));
    const effectiveSystemIdtf = sysExposed ? '' : (el.systemIdtf ?? '');

    const fmtExposed = el.formatRecord !== undefined && keptSet.has(el.formatRecord.commonArcAddr);
    const effectiveFormatIdtf = fmtExposed ? undefined : el.formatIdtf;

    const validMemberContours = [...el.memberOfContours.keys()]
      .filter((cAddr) => cAddr !== addr && contourAddrs.has(cAddr) && keptSet.has(cAddr))
      .sort((a, b) => a - b);
    const memberContourIds = validMemberContours.map((cAddr) => idByAddr.get(cAddr)!);

    let parentId = NO_PARENT;
    if (contourAddrs.has(addr)) {
      const pAddr = contourParentAddr.get(addr);
      parentId = pAddr !== undefined ? (idByAddr.get(pAddr) ?? NO_PARENT) : NO_PARENT;
    } else if (!el.isRootMember || options.includeRootAsContour) {
      parentId = memberContourIds[0] ?? NO_PARENT;
    }

    let proj: SemanticElementProjection;
    if (contourAddrs.has(addr)) {
      proj = {
        id,
        kind: 'contour',
        scType: CONTOUR_SC_TYPE,
        systemIdtf: effectiveSystemIdtf,
        mainIdtfs,
        parentId,
        ...(memberContourIds.length > 0 ? { memberContourIds } : {}),
        scAddr: addr,
      };
    } else if (el.scType.isConnector()) {
      proj = {
        id,
        kind: 'pair',
        scType: el.scType.value,
        systemIdtf: effectiveSystemIdtf,
        mainIdtfs,
        parentId,
        ...(memberContourIds.length > 0 ? { memberContourIds } : {}),
        scAddr: addr,
        beginId: idByAddr.get(el.srcAddr!)!,
        endId: idByAddr.get(el.trgAddr!)!,
      };
    } else {
      const content = el.scType.isLink()
        ? decodeWireLinkContent(el.linkContent, effectiveFormatIdtf)
        : { kind: 'empty' as const, mimeType: '', fileName: '', visible: false, data: '' };
      proj = {
        id,
        kind: 'node',
        scType: el.scType.value,
        systemIdtf: effectiveSystemIdtf,
        mainIdtfs,
        parentId,
        ...(memberContourIds.length > 0 ? { memberContourIds } : {}),
        scAddr: addr,
        content,
      };
    }

    elements.set(id, proj);
    if (options.existingIdByAddr?.has(addr)) updated.push(proj);
    else created.push(proj);

    const ledger = options.ledger;
    if (ledger !== undefined) {
      ledger.unmarkErased(addr);
      ledger.unmarkElementErased(id, addr);

      const freshMainLangs = new Set<string>();
      for (const { lang, record } of foldedMainRecords) {
        freshMainLangs.add(lang);
        ledger.deleteSharedMainIdtfRecord(id, lang);
        ledger.setMainIdtfRecord(id, lang, record);
      }
      for (const prevLang of [...ledger.getMainIdtfRecordsForElement(id).keys()]) {
        if (!freshMainLangs.has(prevLang)) ledger.deleteMainIdtfRecord(id, prevLang);
      }

      const freshSharedLangs = new Set<string>();
      for (const { lang, record } of sharedMainRecords) {
        freshSharedLangs.add(lang);
        ledger.setSharedMainIdtfRecord(id, lang, record);
      }
      for (const prevLang of [...ledger.getSharedMainIdtfRecordsForElement(id).keys()]) {
        if (!freshSharedLangs.has(prevLang)) ledger.deleteSharedMainIdtfRecord(id, prevLang);
      }

      // C2: core system keynodes pulled via GraphPuller are ALWAYS protected (even when `sysExposed` is true!).
      const observedSysIdtf = el.systemIdtf ?? el.systemIdtfRecord?.idtf;
      const isCoreKeynode = observedSysIdtf !== undefined && isCoreSystemKeynodeIdtf(observedSysIdtf);
      if (isCoreKeynode) {
        ledger.setReusedKeynode(id, {
          addr,
          idtf: observedSysIdtf,
          desiredType: proj.scType,
          liveType: el.scType.value,
        });
      }
      const isProtected =
        isCoreKeynode || ledger.getReusedKeynode(id) !== undefined || ledger.isProtectedKeynodeAddr(addr);

      if (!sysExposed && el.systemIdtfRecord !== undefined) {
        if (isProtected) {
          ledger.setSystemIdtfRecord(id, {
            idtf: el.systemIdtfRecord.idtf,
            linkAddr: 0,
            commonArcAddr: 0,
            nrelArcAddr: 0,
          });
        } else {
          ledger.setSystemIdtfRecord(id, el.systemIdtfRecord);
        }
      } else if (!isProtected) {
        ledger.deleteSystemIdtfRecord(id);
      }

      if (!fmtExposed && el.formatRecord !== undefined) ledger.setFormatRecord(id, el.formatRecord);
      else ledger.deleteFormatRecord(id);

      const freshContourIds = new Set<string>();
      for (const cAddr of validMemberContours) {
        const arcAddr = el.memberOfContours.get(cAddr);
        const contourId = idByAddr.get(cAddr);
        if (arcAddr !== undefined && arcAddr > 0 && contourId !== undefined) {
          freshContourIds.add(contourId);
          const rec: MembershipArcRecord = { arcAddr, contourAddr: cAddr, memberAddr: addr };
          ledger.setContourMembershipArc(contourId, id, rec);
        }
      }
      if (options.isFullStructurePull === true) {
        for (const prevCid of [...ledger.getContourMembershipsForMember(id).keys()]) {
          if (!freshContourIds.has(prevCid)) ledger.deleteContourMembershipArc(prevCid, id);
        }
      }
      // When `includeRootAsContour` is true, `rootMembershipArcAddr` is already tracked as a contour arc above!
      if (
        options.includeRootAsContour !== true &&
        options.workspaceIdtf !== undefined &&
        options.workspaceIdtf.length > 0 &&
        el.rootMembershipArcAddr !== undefined &&
        el.rootMembershipArcAddr > 0 &&
        options.rootAddr > 0
      ) {
        ledger.setWorkspaceMembershipArc(options.workspaceIdtf, id, {
          arcAddr: el.rootMembershipArcAddr,
          contourAddr: options.rootAddr,
          memberAddr: addr,
        });
      } else if (
        options.isFullStructurePull === true &&
        options.workspaceIdtf !== undefined &&
        options.workspaceIdtf.length > 0
      ) {
        ledger.deleteWorkspaceMembershipArc(options.workspaceIdtf, id);
      }
    }
  }

  return {
    projection: { elements, canonicalIdByElementId, busOwnerByBusId: new Map() },
    delta: { created, updated, deletedIds: [] },
    warnings,
  };
}
