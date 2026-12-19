/*
 * Pure in-subgraph auxiliary triple folding for `GraphPuller`:
 * folds clean `nrel_main_idtf`, `nrel_system_identifier`, and `nrel_format` triples
 * into element properties and returns the set of auxiliary/service addresses to hide from canvas.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { isValidSystemIdtf } from '../core/model.ts';
import type { ScAddr } from '../core/ostisBoundary.ts';
import { isSupportedFormatIdtf } from './contentCodec.ts';
import type { PullServiceKeynodes, RawPulledElement } from './graphPullHelpers.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';

function isMemberOfNestedContour(el: RawPulledElement, rootAddr: ScAddr): boolean {
  for (const cAddr of el.memberOfContours.keys()) {
    if (cAddr !== rootAddr) return true;
  }
  return false;
}

function addIncident(map: Map<ScAddr, Set<ScAddr>>, target: ScAddr, connector: ScAddr): void {
  let set = map.get(target);
  if (set === undefined) {
    set = new Set<ScAddr>();
    map.set(target, set);
  }
  set.add(connector);
}

function buildIncidentMaps(rawElements: ReadonlyMap<ScAddr, RawPulledElement>): {
  readonly incoming: Map<ScAddr, Set<ScAddr>>;
  readonly outgoing: Map<ScAddr, Set<ScAddr>>;
} {
  const incoming = new Map<ScAddr, Set<ScAddr>>();
  const outgoing = new Map<ScAddr, Set<ScAddr>>();
  for (const el of rawElements.values()) {
    if (!el.scType.isConnector() || el.srcAddr === undefined || el.trgAddr === undefined) continue;
    addIncident(outgoing, el.srcAddr, el.addr);
    addIncident(incoming, el.trgAddr, el.addr);
  }
  return { incoming, outgoing };
}

function totalIncidentCount(
  addr: ScAddr,
  incoming: ReadonlyMap<ScAddr, ReadonlySet<ScAddr>>,
  outgoing: ReadonlyMap<ScAddr, ReadonlySet<ScAddr>>,
): number {
  return (incoming.get(addr)?.size ?? 0) + (outgoing.get(addr)?.size ?? 0);
}

function findSingleIncomingFrom(
  targetAddr: ScAddr,
  expectedSrcAddr: ScAddr,
  rawElements: ReadonlyMap<ScAddr, RawPulledElement>,
  incoming: ReadonlyMap<ScAddr, ReadonlySet<ScAddr>>,
  outgoing: ReadonlyMap<ScAddr, ReadonlySet<ScAddr>>,
): ScAddr | undefined {
  if (expectedSrcAddr <= 0) return undefined;
  const inc = incoming.get(targetAddr);
  if (inc === undefined || inc.size !== 1 || (outgoing.get(targetAddr)?.size ?? 0) !== 0) return undefined;
  const [arcAddr] = inc;
  if (arcAddr === undefined) return undefined;
  const arc = rawElements.get(arcAddr);
  if (
    arc === undefined ||
    arc.srcAddr !== expectedSrcAddr ||
    !arc.scType.isMembershipArc() ||
    !arc.scType.isPos() ||
    totalIncidentCount(arcAddr, incoming, outgoing) !== 0
  ) {
    return undefined;
  }
  return arcAddr;
}

interface MainIdtfCandidate {
  readonly target: RawPulledElement;
  readonly lang: string;
  readonly text: string;
  readonly linkAddr: ScAddr;
  readonly commonArcAddr: ScAddr;
  readonly nrelArcAddr: ScAddr;
  readonly langArcAddr: ScAddr;
  readonly langAddr: ScAddr;
}

/**
 * Folds clean in-subgraph `nrel_main_idtf`, `nrel_system_identifier`, and `nrel_format` triples
 * into element properties, returning the set of folded auxiliary and unused service addresses.
 */
export function foldInternalAuxiliaryTriples(
  rawElements: Map<ScAddr, RawPulledElement>,
  service: PullServiceKeynodes,
  rootAddr: ScAddr,
  foldMainIdtf: boolean,
): Set<ScAddr> {
  const foldedAddrs = new Set<ScAddr>();
  const candidateServiceNodes = new Set<ScAddr>();
  const { incoming, outgoing } = buildIncidentMaps(rawElements);
  const mainIdtfCandidates = new Map<string, MainIdtfCandidate[]>();

  for (const el of rawElements.values()) {
    if (!el.scType.isCommonArc() || el.srcAddr === undefined || el.trgAddr === undefined) continue;
    const target = rawElements.get(el.srcAddr);
    const dest = rawElements.get(el.trgAddr);
    if (target === undefined || dest === undefined) continue;

    // 1. Fold `X => nrel_system_identifier: [sys_idtf]`
    const sysNrelArc = findSingleIncomingFrom(el.addr, service.nrelSystemIdtfAddr, rawElements, incoming, outgoing);
    const sysNrelEl = sysNrelArc !== undefined ? rawElements.get(sysNrelArc) : undefined;
    if (
      sysNrelArc !== undefined &&
      rootAddr !== service.nrelSystemIdtfAddr &&
      rootAddr !== dest.addr &&
      !isMemberOfNestedContour(el, rootAddr) &&
      !(sysNrelEl !== undefined && isMemberOfNestedContour(sysNrelEl, rootAddr)) &&
      !isMemberOfNestedContour(dest, rootAddr) &&
      dest.scType.isLink() &&
      !dest.scType.isClass() &&
      dest.linkContent?.type === 'string' &&
      totalIncidentCount(dest.addr, incoming, outgoing) === 1 &&
      isValidSystemIdtf(String(dest.linkContent.value)) &&
      isValidWireSystemIdtf(String(dest.linkContent.value))
    ) {
      const idtf = String(dest.linkContent.value);
      if (target.systemIdtf === undefined || target.systemIdtf === idtf) {
        target.systemIdtf = idtf;
        target.systemIdtfRecord = { idtf, linkAddr: dest.addr, commonArcAddr: el.addr, nrelArcAddr: sysNrelArc };
        foldedAddrs.add(dest.addr);
        foldedAddrs.add(el.addr);
        foldedAddrs.add(sysNrelArc);
        candidateServiceNodes.add(service.nrelSystemIdtfAddr);
      }
      continue;
    }

    // 2. Fold `link => nrel_format: format_*` (only built-in formats supported losslessly by contentCodec, M15)
    const fmtNrelArc = findSingleIncomingFrom(el.addr, service.nrelFormatAddr, rawElements, incoming, outgoing);
    const fmtNrelEl = fmtNrelArc !== undefined ? rawElements.get(fmtNrelArc) : undefined;
    const fmtIdtf = service.formatIdtfByAddr.get(dest.addr) ?? dest.systemIdtf;
    if (
      fmtNrelArc !== undefined &&
      rootAddr !== service.nrelFormatAddr &&
      rootAddr !== dest.addr &&
      !isMemberOfNestedContour(el, rootAddr) &&
      !(fmtNrelEl !== undefined && isMemberOfNestedContour(fmtNrelEl, rootAddr)) &&
      target.scType.isLink() &&
      fmtIdtf !== undefined &&
      isSupportedFormatIdtf(fmtIdtf)
    ) {
      if (target.formatIdtf === undefined || target.formatIdtf === fmtIdtf) {
        target.formatIdtf = fmtIdtf;
        target.formatRecord = { formatIdtf: fmtIdtf, commonArcAddr: el.addr, nrelArcAddr: fmtNrelArc };
        foldedAddrs.add(el.addr);
        foldedAddrs.add(fmtNrelArc);
        candidateServiceNodes.add(service.nrelFormatAddr);
        candidateServiceNodes.add(dest.addr);
      }
      continue;
    }

    // 3. Collect clean `X => nrel_main_idtf: [text] (* <- lang_*;; *)` candidates
    if (!foldMainIdtf || rootAddr === service.nrelMainIdtfAddr || rootAddr === dest.addr) continue;
    const mainNrelArc = findSingleIncomingFrom(el.addr, service.nrelMainIdtfAddr, rawElements, incoming, outgoing);
    const mainNrelEl = mainNrelArc !== undefined ? rawElements.get(mainNrelArc) : undefined;
    if (
      mainNrelArc === undefined ||
      isMemberOfNestedContour(el, rootAddr) ||
      (mainNrelEl !== undefined && isMemberOfNestedContour(mainNrelEl, rootAddr)) ||
      isMemberOfNestedContour(dest, rootAddr) ||
      !dest.scType.isLink() ||
      dest.scType.isClass() ||
      dest.linkContent?.type !== 'string' ||
      dest.systemIdtf !== undefined ||
      dest.formatIdtf !== undefined
    ) {
      continue;
    }
    const destInc = incoming.get(dest.addr);
    const destOut = outgoing.get(dest.addr);
    if (destInc === undefined || (destOut?.size ?? 0) !== 0) continue;

    let langArcAddr: ScAddr | undefined;
    let langAddr: ScAddr | undefined;
    let langIdtf: string | undefined;
    if (destInc.size === 2) {
      for (const incArcAddr of destInc) {
        if (incArcAddr === el.addr) continue;
        const incArc = rawElements.get(incArcAddr);
        if (
          incArc === undefined ||
          incArc.srcAddr === undefined ||
          incArc.srcAddr === rootAddr ||
          isMemberOfNestedContour(incArc, rootAddr) ||
          !incArc.scType.isMembershipArc() ||
          !incArc.scType.isPos() ||
          totalIncidentCount(incArcAddr, incoming, outgoing) !== 0
        ) {
          continue;
        }
        const candidateLang = service.langIdtfByAddr.get(incArc.srcAddr) ?? rawElements.get(incArc.srcAddr)?.systemIdtf;
        if (candidateLang !== undefined && /^lang_[a-zA-Z0-9_]+$/.test(candidateLang)) {
          langArcAddr = incArcAddr;
          langAddr = incArc.srcAddr;
          langIdtf = candidateLang;
        }
      }
    } else if (destInc.size === 1) {
      // 1-hop neighborhood pulls omit `lang_* -> link` (2 hops away); fold if hydration already confirmed a unique lang record.
      for (const [hydratedLang, entry] of target.mainIdtfs) {
        if (
          entry.record !== undefined &&
          entry.record.linkAddr === dest.addr &&
          entry.record.commonArcAddr === el.addr
        ) {
          langArcAddr = entry.record.langArcAddr;
          langAddr = 0;
          langIdtf = hydratedLang;
          break;
        }
      }
    } else {
      continue;
    }

    if (langArcAddr !== undefined && langAddr !== undefined && langIdtf !== undefined) {
      const key = `${target.addr}\0${langIdtf}`;
      let list = mainIdtfCandidates.get(key);
      if (list === undefined) {
        list = [];
        mainIdtfCandidates.set(key, list);
      }
      list.push({
        target,
        lang: langIdtf,
        text: String(dest.linkContent.value),
        linkAddr: dest.addr,
        commonArcAddr: el.addr,
        nrelArcAddr: mainNrelArc,
        langArcAddr,
        langAddr,
      });
    }
  }

  for (const list of mainIdtfCandidates.values()) {
    if (list.length !== 1) continue;
    const item = list[0]!;
    const existing = item.target.mainIdtfs.get(item.lang);
    if (existing !== undefined && existing.text !== item.text) continue;
    item.target.mainIdtfs.set(item.lang, {
      text: item.text,
      record: {
        linkAddr: item.linkAddr,
        commonArcAddr: item.commonArcAddr,
        nrelArcAddr: item.nrelArcAddr,
        langArcAddr: item.langArcAddr,
        text: item.text,
      },
    });
    foldedAddrs.add(item.linkAddr);
    foldedAddrs.add(item.commonArcAddr);
    foldedAddrs.add(item.nrelArcAddr);
    if (item.langAddr > 0) {
      foldedAddrs.add(item.langArcAddr);
      candidateServiceNodes.add(item.langAddr);
    }
    candidateServiceNodes.add(service.nrelMainIdtfAddr);
  }

  // Hide service nodes only when they have no remaining non-folded edges, are not the pulled root,
  // and are not explicit members of a nested contour (M4).
  for (const svcAddr of candidateServiceNodes) {
    if (svcAddr <= 0 || svcAddr === rootAddr) continue;
    const svcEl = rawElements.get(svcAddr);
    if (svcEl === undefined || isMemberOfNestedContour(svcEl, rootAddr)) continue;
    let hasSurvivingEdge = false;
    for (const c of incoming.get(svcAddr) ?? []) {
      if (!foldedAddrs.has(c)) {
        hasSurvivingEdge = true;
        break;
      }
    }
    if (!hasSurvivingEdge) {
      for (const c of outgoing.get(svcAddr) ?? []) {
        if (!foldedAddrs.has(c)) {
          hasSurvivingEdge = true;
          break;
        }
      }
    }
    if (!hasSurvivingEdge) foldedAddrs.add(svcAddr);
  }

  return foldedAddrs;
}
