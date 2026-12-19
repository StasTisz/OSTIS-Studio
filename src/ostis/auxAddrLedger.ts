/*
 * Session-scoped ledger of auxiliary `sc-memory` addresses owned by canonical SCg elements
 * (contour/workspace membership arcs, folded `nrel_main_idtf` 4-tuples, `nrel_system_identifier`
 * 3-tuples, and `nrel_format` pairs) plus bounded Undo resurrection tombstones (`erasedAddrs`).
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';

/** Tracked auxiliary `sc-memory` elements for a single folded `(elementId, lang)` `nrel_main_idtf`. */
export interface MainIdtfAuxRecord {
  readonly linkAddr: ScAddr;
  readonly commonArcAddr: ScAddr;
  readonly nrelArcAddr: ScAddr;
  /** Positive `ScAddr` of `lang_* -> link` membership arc, or `0` when untagged. */
  readonly langArcAddr: ScAddr;
  readonly text: string;
}

/** Tracked non-owning reference to a shared `nrel_main_idtf` link (multi-language or multi-element). */
export type SharedMainIdtfAuxRecord = MainIdtfAuxRecord;

/** Tracked auxiliary `sc-memory` elements for an element's `nrel_system_identifier` triple. */
export interface SystemIdtfAuxRecord {
  readonly idtf: string;
  readonly linkAddr: ScAddr;
  readonly commonArcAddr: ScAddr;
  readonly nrelArcAddr: ScAddr;
}

/** Tracked auxiliary `sc-memory` elements for a link's `nrel_format` relation pair. */
export interface FormatAuxRecord {
  readonly formatIdtf: string;
  readonly commonArcAddr: ScAddr;
  readonly nrelArcAddr: ScAddr;
}

/** Tracked membership arc connecting a contour or workspace structure to a member element. */
export interface MembershipArcRecord {
  readonly arcAddr: ScAddr;
  readonly contourAddr: ScAddr;
  readonly memberAddr: ScAddr;
}

/** Tracked pre-existing KB keynode reused by a local element (guards re-push against erasing KB keynodes). */
export interface ReusedKeynodeRecord {
  readonly addr: ScAddr;
  readonly idtf: string;
  readonly desiredType: number;
  readonly liveType: number;
}

/** Configuration options for `AuxAddrLedger`. */
export interface AuxAddrLedgerOptions {
  /** Maximum FIFO tombstone entries retained in `erasedAddrs` (default `4096`). */
  readonly maxErasedAddrs?: number;
}

/** Diagnostic counts of currently tracked auxiliary records and tombstones. */
export interface AuxAddrLedgerStats {
  readonly contourMembershipArcs: number;
  readonly workspaceMembershipArcs: number;
  readonly mainIdtfRecords: number;
  readonly systemIdtfRecords: number;
  readonly formatRecords: number;
  readonly erasedAddrs: number;
}

const DEFAULT_MAX_ERASED_ADDRS = 4096;

function compositeKey(first: string, second: string): string {
  return `${first}\0${second}`;
}

function addPositiveAddrs(out: Set<ScAddr>, addrs: readonly ScAddr[]): void {
  for (const addr of addrs) {
    if (Number.isInteger(addr) && addr > 0) out.add(addr);
  }
}

/**
 * Tracks auxiliary `sc-memory` elements created/observed for canonical SCg elements
 * and records bounded erased `ScAddr` tombstones so elements resurrected via local `Ctrl+Z`
 * are safely recreated without conflicting with `sc-machine` `ScAddr` recycling.
 */
export class AuxAddrLedger {
  private readonly maxErasedAddrs: number;
  private readonly contourMembershipArcs = new Map<string, MembershipArcRecord>();
  private readonly contourIdsByMember = new Map<string, Set<string>>();
  private readonly memberIdsByContour = new Map<string, Set<string>>();
  private readonly workspaceMembershipArcs = new Map<string, MembershipArcRecord>();
  private readonly workspaceIdtfsByMember = new Map<string, Set<string>>();
  private readonly mainIdtfRecords = new Map<string, MainIdtfAuxRecord>();
  private readonly mainIdtfLangsByElement = new Map<string, Set<string>>();
  private readonly sharedMainIdtfRecords = new Map<string, SharedMainIdtfAuxRecord>();
  private readonly sharedMainIdtfLangsByElement = new Map<string, Set<string>>();
  private readonly systemIdtfRecords = new Map<string, SystemIdtfAuxRecord>();
  private readonly formatRecords = new Map<string, FormatAuxRecord>();
  private readonly reusedKeynodes = new Map<string, ReusedKeynodeRecord>();
  private readonly protectedKeynodeAddrs = new Set<ScAddr>();
  private readonly erasedAddrs = new Set<ScAddr>();
  private readonly erasedByElement = new Map<string, Set<ScAddr>>();
  private readonly auxAddrCounts = new Map<ScAddr, number>();

  constructor(options?: AuxAddrLedgerOptions) {
    const cap = options?.maxErasedAddrs;
    this.maxErasedAddrs =
      cap !== undefined && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : DEFAULT_MAX_ERASED_ADDRS;
  }

  /* ----------------------------------------------------- Contour Membership Arcs */

  setContourMembershipArc(contourId: string, memberId: string, record: MembershipArcRecord): void {
    const key = compositeKey(contourId, memberId);
    const prev = this.contourMembershipArcs.get(key);
    if (prev !== undefined) this.untrackAuxAddr(prev.arcAddr);
    this.contourMembershipArcs.set(key, record);
    this.trackAuxAddr(record.arcAddr);
    this.addSecondaryIndex(this.contourIdsByMember, memberId, contourId);
    this.addSecondaryIndex(this.memberIdsByContour, contourId, memberId);
  }

  getContourMembershipArc(contourId: string, memberId: string): MembershipArcRecord | undefined {
    return this.contourMembershipArcs.get(compositeKey(contourId, memberId));
  }

  deleteContourMembershipArc(contourId: string, memberId: string): MembershipArcRecord | undefined {
    const key = compositeKey(contourId, memberId);
    const prev = this.contourMembershipArcs.get(key);
    if (prev === undefined) return undefined;
    this.contourMembershipArcs.delete(key);
    this.untrackAuxAddr(prev.arcAddr);
    this.removeSecondaryIndex(this.contourIdsByMember, memberId, contourId);
    this.removeSecondaryIndex(this.memberIdsByContour, contourId, memberId);
    return prev;
  }

  getContourMembershipsForMember(memberId: string): ReadonlyMap<string, MembershipArcRecord> {
    return this.collectSecondary(this.contourIdsByMember, this.contourMembershipArcs, memberId, true);
  }

  getContourMembershipsForContour(contourId: string): ReadonlyMap<string, MembershipArcRecord> {
    return this.collectSecondary(this.memberIdsByContour, this.contourMembershipArcs, contourId, false);
  }

  /* ----------------------------------------------------- Workspace Membership Arcs */

  setWorkspaceMembershipArc(workspaceIdtf: string, memberId: string, record: MembershipArcRecord): void {
    const key = compositeKey(workspaceIdtf, memberId);
    const prev = this.workspaceMembershipArcs.get(key);
    if (prev !== undefined) this.untrackAuxAddr(prev.arcAddr);
    this.workspaceMembershipArcs.set(key, record);
    this.trackAuxAddr(record.arcAddr);
    this.addSecondaryIndex(this.workspaceIdtfsByMember, memberId, workspaceIdtf);
  }

  getWorkspaceMembershipArc(workspaceIdtf: string, memberId: string): MembershipArcRecord | undefined {
    return this.workspaceMembershipArcs.get(compositeKey(workspaceIdtf, memberId));
  }

  deleteWorkspaceMembershipArc(workspaceIdtf: string, memberId: string): MembershipArcRecord | undefined {
    const key = compositeKey(workspaceIdtf, memberId);
    const prev = this.workspaceMembershipArcs.get(key);
    if (prev === undefined) return undefined;
    this.workspaceMembershipArcs.delete(key);
    this.untrackAuxAddr(prev.arcAddr);
    this.removeSecondaryIndex(this.workspaceIdtfsByMember, memberId, workspaceIdtf);
    return prev;
  }

  getWorkspaceMembershipsForMember(memberId: string): ReadonlyMap<string, MembershipArcRecord> {
    return this.collectSecondary(this.workspaceIdtfsByMember, this.workspaceMembershipArcs, memberId, true);
  }

  /* ----------------------------------------------------- Main Identifiers (`nrel_main_idtf`) */

  setMainIdtfRecord(elementId: string, lang: string, record: MainIdtfAuxRecord): void {
    const key = compositeKey(elementId, lang);
    const prev = this.mainIdtfRecords.get(key);
    if (prev !== undefined)
      this.adjustAuxAddrs([prev.linkAddr, prev.commonArcAddr, prev.nrelArcAddr, prev.langArcAddr], -1);
    this.mainIdtfRecords.set(key, record);
    this.adjustAuxAddrs([record.linkAddr, record.commonArcAddr, record.nrelArcAddr, record.langArcAddr], 1);
    this.addSecondaryIndex(this.mainIdtfLangsByElement, elementId, lang);
  }

  getMainIdtfRecord(elementId: string, lang: string): MainIdtfAuxRecord | undefined {
    return this.mainIdtfRecords.get(compositeKey(elementId, lang));
  }

  deleteMainIdtfRecord(elementId: string, lang: string): MainIdtfAuxRecord | undefined {
    const key = compositeKey(elementId, lang);
    const prev = this.mainIdtfRecords.get(key);
    if (prev === undefined) return undefined;
    this.mainIdtfRecords.delete(key);
    this.adjustAuxAddrs([prev.linkAddr, prev.commonArcAddr, prev.nrelArcAddr, prev.langArcAddr], -1);
    this.removeSecondaryIndex(this.mainIdtfLangsByElement, elementId, lang);
    return prev;
  }

  getMainIdtfRecordsForElement(elementId: string): ReadonlyMap<string, MainIdtfAuxRecord> {
    return this.collectSecondary(this.mainIdtfLangsByElement, this.mainIdtfRecords, elementId, false);
  }

  /** Tracks a shared `nrel_main_idtf` link without claiming exclusive ownership of `linkAddr`. */
  setSharedMainIdtfRecord(elementId: string, lang: string, record: SharedMainIdtfAuxRecord): void {
    this.sharedMainIdtfRecords.set(compositeKey(elementId, lang), record);
    this.addSecondaryIndex(this.sharedMainIdtfLangsByElement, elementId, lang);
    this.unmarkErasedMany([record.linkAddr, record.commonArcAddr, record.nrelArcAddr, record.langArcAddr]);
  }

  getSharedMainIdtfRecord(elementId: string, lang: string): SharedMainIdtfAuxRecord | undefined {
    return this.sharedMainIdtfRecords.get(compositeKey(elementId, lang));
  }

  deleteSharedMainIdtfRecord(elementId: string, lang: string): SharedMainIdtfAuxRecord | undefined {
    const key = compositeKey(elementId, lang);
    const prev = this.sharedMainIdtfRecords.get(key);
    if (prev === undefined) return undefined;
    this.sharedMainIdtfRecords.delete(key);
    this.removeSecondaryIndex(this.sharedMainIdtfLangsByElement, elementId, lang);
    return prev;
  }

  getSharedMainIdtfRecordsForElement(elementId: string): ReadonlyMap<string, SharedMainIdtfAuxRecord> {
    return this.collectSecondary(this.sharedMainIdtfLangsByElement, this.sharedMainIdtfRecords, elementId, false);
  }

  /* ----------------------------------------------------- System Identifiers & Formats */

  setSystemIdtfRecord(elementId: string, record: SystemIdtfAuxRecord): void {
    const prev = this.systemIdtfRecords.get(elementId);
    if (prev !== undefined) this.adjustAuxAddrs([prev.linkAddr, prev.commonArcAddr, prev.nrelArcAddr], -1);
    this.systemIdtfRecords.set(elementId, record);
    this.adjustAuxAddrs([record.linkAddr, record.commonArcAddr, record.nrelArcAddr], 1);
  }

  getSystemIdtfRecord(elementId: string): SystemIdtfAuxRecord | undefined {
    return this.systemIdtfRecords.get(elementId);
  }

  deleteSystemIdtfRecord(elementId: string): SystemIdtfAuxRecord | undefined {
    const prev = this.systemIdtfRecords.get(elementId);
    if (prev === undefined) return undefined;
    this.systemIdtfRecords.delete(elementId);
    this.adjustAuxAddrs([prev.linkAddr, prev.commonArcAddr, prev.nrelArcAddr], -1);
    return prev;
  }

  setFormatRecord(elementId: string, record: FormatAuxRecord): void {
    const prev = this.formatRecords.get(elementId);
    if (prev !== undefined) this.adjustAuxAddrs([prev.commonArcAddr, prev.nrelArcAddr], -1);
    this.formatRecords.set(elementId, record);
    this.adjustAuxAddrs([record.commonArcAddr, record.nrelArcAddr], 1);
  }

  getFormatRecord(elementId: string): FormatAuxRecord | undefined {
    return this.formatRecords.get(elementId);
  }

  deleteFormatRecord(elementId: string): FormatAuxRecord | undefined {
    const prev = this.formatRecords.get(elementId);
    if (prev === undefined) return undefined;
    this.formatRecords.delete(elementId);
    this.adjustAuxAddrs([prev.commonArcAddr, prev.nrelArcAddr], -1);
    return prev;
  }

  /* ----------------------------------------------------- Reused KB Keynodes */

  setReusedKeynode(elementId: string, record: ReusedKeynodeRecord): void {
    this.reusedKeynodes.set(elementId, record);
    if (Number.isInteger(record.addr) && record.addr > 0) this.protectedKeynodeAddrs.add(record.addr);
    this.unmarkErased(record.addr);
  }

  getReusedKeynode(elementId: string): ReusedKeynodeRecord | undefined {
    return this.reusedKeynodes.get(elementId);
  }

  /** True when `addr` was ever observed as a reused or core protected KB keynode in this session (survives Delete -> Undo). */
  isProtectedKeynodeAddr(addr: ScAddr | undefined): boolean {
    return addr !== undefined && this.protectedKeynodeAddrs.has(addr);
  }

  deleteReusedKeynode(elementId: string): void {
    this.reusedKeynodes.delete(elementId);
  }

  /* ----------------------------------------------------- Undo Tombstones */

  /** Marks positive `ScAddr`s as erased with FIFO cap so tombstones cannot leak memory. */
  markErased(addrs: Iterable<ScAddr>): void {
    for (const addr of addrs) {
      if (Number.isInteger(addr) && addr > 0) {
        this.erasedAddrs.delete(addr);
        this.erasedAddrs.add(addr);
        while (this.erasedAddrs.size > this.maxErasedAddrs) {
          const oldest = this.erasedAddrs.values().next().value;
          if (oldest === undefined) break;
          this.erasedAddrs.delete(oldest);
        }
      }
    }
  }

  /** Records an element-scoped tombstone `(elementId, deadAddr)` for safe `Ctrl+Z` detection even after `ScAddr` recycling. */
  markElementErased(elementId: string, addr: ScAddr | undefined): void {
    if (addr === undefined || !Number.isInteger(addr) || addr <= 0) return;
    let set = this.erasedByElement.get(elementId);
    if (set === undefined) {
      set = new Set<ScAddr>();
      this.erasedByElement.set(elementId, set);
    }
    set.add(addr);
    while (this.erasedByElement.size > this.maxErasedAddrs) {
      const oldestKey = this.erasedByElement.keys().next().value;
      if (oldestKey === undefined) break;
      this.erasedByElement.delete(oldestKey);
    }
  }

  /** True when `addr` was explicitly erased for `elementId` (even if later recycled by another element). */
  isElementErased(elementId: string, addr: ScAddr | undefined): boolean {
    return addr !== undefined && this.erasedByElement.get(elementId)?.has(addr) === true;
  }

  /** Removes a specific reallocated `addr` from `elementId`'s tombstones while retaining other historical dead addrs. */
  unmarkElementErased(elementId: string, addr: ScAddr): void {
    const set = this.erasedByElement.get(elementId);
    if (set === undefined) return;
    set.delete(addr);
    if (set.size === 0) this.erasedByElement.delete(elementId);
  }

  /** Returns `true` when `addr` is a recorded server tombstone (unsafe to update/delete again). */
  isErased(addr: ScAddr | undefined): boolean {
    return addr !== undefined && this.erasedAddrs.has(addr);
  }

  /** Removes a tombstone entry once `addr` is confirmed live/reallocated on the server. */
  unmarkErased(addr: ScAddr): void {
    this.erasedAddrs.delete(addr);
  }

  /** Removes multiple live/reallocated `ScAddr`s from global tombstones in one pass. */
  unmarkErasedMany(addrs: Iterable<ScAddr>): void {
    for (const addr of addrs) {
      if (Number.isInteger(addr) && addr > 0) this.erasedAddrs.delete(addr);
    }
  }

  /** Read-only view of all recorded tombstones in the current session. */
  getErasedAddrs(): ReadonlySet<ScAddr> {
    return this.erasedAddrs;
  }

  /* ----------------------------------------------------- Lifecycle & Queries */

  /** Collects ONLY local contour and workspace membership arc `ScAddr`s for `elementId` (used for protected KB keynodes). */
  collectElementMembershipArcAddrs(elementId: string): ScAddr[] {
    const collected = new Set<ScAddr>();
    for (const rec of this.getContourMembershipsForMember(elementId).values())
      addPositiveAddrs(collected, [rec.arcAddr]);
    for (const rec of this.getContourMembershipsForContour(elementId).values())
      addPositiveAddrs(collected, [rec.arcAddr]);
    for (const rec of this.getWorkspaceMembershipsForMember(elementId).values())
      addPositiveAddrs(collected, [rec.arcAddr]);
    return [...collected];
  }

  /** Collects all distinct positive auxiliary `ScAddr`s owned by `elementId` without mutating the ledger. */
  collectElementAuxAddrs(elementId: string): ScAddr[] {
    const collected = new Set<ScAddr>(this.collectElementMembershipArcAddrs(elementId));
    for (const rec of this.getMainIdtfRecordsForElement(elementId).values()) {
      addPositiveAddrs(collected, [rec.nrelArcAddr, rec.langArcAddr, rec.commonArcAddr, rec.linkAddr]);
    }
    const sysRec = this.systemIdtfRecords.get(elementId);
    if (sysRec !== undefined) addPositiveAddrs(collected, [sysRec.nrelArcAddr, sysRec.commonArcAddr, sysRec.linkAddr]);
    const fmtRec = this.formatRecords.get(elementId);
    if (fmtRec !== undefined) addPositiveAddrs(collected, [fmtRec.nrelArcAddr, fmtRec.commonArcAddr]);
    return [...collected];
  }

  /** Removes all auxiliary records owned by `elementId` and returns their positive `ScAddr`s. */
  removeElement(elementId: string): ScAddr[] {
    const collected = this.collectElementAuxAddrs(elementId);
    for (const lang of [...(this.mainIdtfLangsByElement.get(elementId) ?? [])]) {
      this.deleteMainIdtfRecord(elementId, lang);
    }
    for (const lang of [...(this.sharedMainIdtfLangsByElement.get(elementId) ?? [])]) {
      this.deleteSharedMainIdtfRecord(elementId, lang);
    }
    this.deleteSystemIdtfRecord(elementId);
    this.deleteFormatRecord(elementId);
    this.reusedKeynodes.delete(elementId);
    for (const contourId of [...(this.contourIdsByMember.get(elementId) ?? [])]) {
      this.deleteContourMembershipArc(contourId, elementId);
    }
    for (const memberId of [...(this.memberIdsByContour.get(elementId) ?? [])]) {
      this.deleteContourMembershipArc(elementId, memberId);
    }
    for (const workspaceIdtf of [...(this.workspaceIdtfsByMember.get(elementId) ?? [])]) {
      this.deleteWorkspaceMembershipArc(workspaceIdtf, elementId);
    }
    return collected;
  }

  /** O(1) check whether `addr` is currently tracked as any auxiliary element in this ledger. */
  isAuxAddr(addr: ScAddr): boolean {
    return (this.auxAddrCounts.get(addr) ?? 0) > 0;
  }

  /** Clears all auxiliary records and tombstones (called on disconnect or server restart). */
  clear(): void {
    this.contourMembershipArcs.clear();
    this.contourIdsByMember.clear();
    this.memberIdsByContour.clear();
    this.workspaceMembershipArcs.clear();
    this.workspaceIdtfsByMember.clear();
    this.mainIdtfRecords.clear();
    this.mainIdtfLangsByElement.clear();
    this.sharedMainIdtfRecords.clear();
    this.sharedMainIdtfLangsByElement.clear();
    this.systemIdtfRecords.clear();
    this.formatRecords.clear();
    this.reusedKeynodes.clear();
    this.protectedKeynodeAddrs.clear();
    this.erasedAddrs.clear();
    this.erasedByElement.clear();
    this.auxAddrCounts.clear();
  }

  /** Snapshot of record counts for diagnostics and tests. */
  getStats(): AuxAddrLedgerStats {
    return {
      contourMembershipArcs: this.contourMembershipArcs.size,
      workspaceMembershipArcs: this.workspaceMembershipArcs.size,
      mainIdtfRecords: this.mainIdtfRecords.size,
      systemIdtfRecords: this.systemIdtfRecords.size,
      formatRecords: this.formatRecords.size,
      erasedAddrs: this.erasedAddrs.size,
    };
  }

  private collectSecondary<T>(
    index: ReadonlyMap<string, ReadonlySet<string>>,
    store: ReadonlyMap<string, T>,
    ownerKey: string,
    ownerIsSecond: boolean,
  ): Map<string, T> {
    const result = new Map<string, T>();
    for (const subKey of index.get(ownerKey) ?? []) {
      const rec = store.get(ownerIsSecond ? compositeKey(subKey, ownerKey) : compositeKey(ownerKey, subKey));
      if (rec !== undefined) result.set(subKey, rec);
    }
    return result;
  }

  private adjustAuxAddrs(addrs: readonly ScAddr[], delta: 1 | -1): void {
    for (const addr of addrs) {
      if (delta === 1) this.trackAuxAddr(addr);
      else this.untrackAuxAddr(addr);
    }
  }

  private trackAuxAddr(addr: ScAddr): void {
    if (!Number.isInteger(addr) || addr <= 0) return;
    this.erasedAddrs.delete(addr);
    this.auxAddrCounts.set(addr, (this.auxAddrCounts.get(addr) ?? 0) + 1);
  }

  private untrackAuxAddr(addr: ScAddr): void {
    if (!Number.isInteger(addr) || addr <= 0) return;
    const next = (this.auxAddrCounts.get(addr) ?? 0) - 1;
    if (next <= 0) this.auxAddrCounts.delete(addr);
    else this.auxAddrCounts.set(addr, next);
  }

  private addSecondaryIndex(map: Map<string, Set<string>>, key: string, value: string): void {
    let set = map.get(key);
    if (set === undefined) {
      set = new Set<string>();
      map.set(key, set);
    }
    set.add(value);
  }

  private removeSecondaryIndex(map: Map<string, Set<string>>, key: string, value: string): void {
    const set = map.get(key);
    if (set === undefined) return;
    set.delete(value);
    if (set.size === 0) map.delete(key);
  }
}
