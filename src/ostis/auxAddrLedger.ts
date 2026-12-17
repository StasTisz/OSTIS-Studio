/*
 * Session-scoped ledger of auxiliary `sc-memory` addresses owned by canonical SCg elements
 * (contour/workspace membership arcs, folded `nrel_main_idtf` 4-tuples, `nrel_system_identifier`
 * 3-tuples, and `nrel_format` pairs) plus Undo resurrection tombstones (`erasedAddrs`).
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

/** Diagnostic counts of currently tracked auxiliary records and tombstones. */
export interface AuxAddrLedgerStats {
  readonly contourMembershipArcs: number;
  readonly workspaceMembershipArcs: number;
  readonly mainIdtfRecords: number;
  readonly systemIdtfRecords: number;
  readonly formatRecords: number;
  readonly erasedAddrs: number;
}

function compositeKey(first: string, second: string): string {
  return `${first}\0${second}`;
}

function addPositiveAddr(out: Set<ScAddr>, addr: ScAddr): void {
  if (Number.isInteger(addr) && addr > 0) out.add(addr);
}

/**
 * Tracks auxiliary `sc-memory` elements created/observed for canonical SCg elements
 * and records erased `ScAddr` tombstones so elements resurrected via local `Ctrl+Z`
 * are safely recreated instead of mutating dead server addresses.
 */
export class AuxAddrLedger {
  private readonly contourMembershipArcs = new Map<string, MembershipArcRecord>();
  private readonly contourIdsByMember = new Map<string, Set<string>>();
  private readonly memberIdsByContour = new Map<string, Set<string>>();

  private readonly workspaceMembershipArcs = new Map<string, MembershipArcRecord>();
  private readonly workspaceIdtfsByMember = new Map<string, Set<string>>();

  private readonly mainIdtfRecords = new Map<string, MainIdtfAuxRecord>();
  private readonly mainIdtfLangsByElement = new Map<string, Set<string>>();

  private readonly systemIdtfRecords = new Map<string, SystemIdtfAuxRecord>();
  private readonly formatRecords = new Map<string, FormatAuxRecord>();
  private readonly reusedKeynodes = new Map<string, ReusedKeynodeRecord>();

  private readonly erasedAddrs = new Set<ScAddr>();
  private readonly auxAddrCounts = new Map<ScAddr, number>();

  /* ----------------------------------------------------- Contour Membership Arcs */

  /** Records or updates the `contourAddr -> memberAddr` membership arc for `(contourId, memberId)`. */
  setContourMembershipArc(contourId: string, memberId: string, record: MembershipArcRecord): void {
    const key = compositeKey(contourId, memberId);
    const prev = this.contourMembershipArcs.get(key);
    if (prev !== undefined) {
      this.untrackAuxAddr(prev.arcAddr);
    }
    this.contourMembershipArcs.set(key, record);
    this.trackAuxAddr(record.arcAddr);
    this.addSecondaryIndex(this.contourIdsByMember, memberId, contourId);
    this.addSecondaryIndex(this.memberIdsByContour, contourId, memberId);
  }

  /** Returns the tracked contour membership arc for `(contourId, memberId)`, if any. */
  getContourMembershipArc(contourId: string, memberId: string): MembershipArcRecord | undefined {
    return this.contourMembershipArcs.get(compositeKey(contourId, memberId));
  }

  /** Removes and returns the tracked contour membership arc for `(contourId, memberId)`. */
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

  /** Returns all tracked contour membership arcs where `memberId` is the member (`contourId -> record`). */
  getContourMembershipsForMember(memberId: string): ReadonlyMap<string, MembershipArcRecord> {
    const result = new Map<string, MembershipArcRecord>();
    const contourIds = this.contourIdsByMember.get(memberId);
    if (contourIds === undefined) return result;
    for (const contourId of contourIds) {
      const rec = this.contourMembershipArcs.get(compositeKey(contourId, memberId));
      if (rec !== undefined) result.set(contourId, rec);
    }
    return result;
  }

  /** Returns all tracked contour membership arcs owned by `contourId` (`memberId -> record`). */
  getContourMembershipsForContour(contourId: string): ReadonlyMap<string, MembershipArcRecord> {
    const result = new Map<string, MembershipArcRecord>();
    const memberIds = this.memberIdsByContour.get(contourId);
    if (memberIds === undefined) return result;
    for (const memberId of memberIds) {
      const rec = this.contourMembershipArcs.get(compositeKey(contourId, memberId));
      if (rec !== undefined) result.set(memberId, rec);
    }
    return result;
  }

  /* ----------------------------------------------------- Workspace Membership Arcs */

  /** Records or updates the `workspaceAddr -> memberAddr` arc for a top-level element. */
  setWorkspaceMembershipArc(workspaceIdtf: string, memberId: string, record: MembershipArcRecord): void {
    const key = compositeKey(workspaceIdtf, memberId);
    const prev = this.workspaceMembershipArcs.get(key);
    if (prev !== undefined) {
      this.untrackAuxAddr(prev.arcAddr);
    }
    this.workspaceMembershipArcs.set(key, record);
    this.trackAuxAddr(record.arcAddr);
    this.addSecondaryIndex(this.workspaceIdtfsByMember, memberId, workspaceIdtf);
  }

  /** Returns the tracked workspace membership arc for `(workspaceIdtf, memberId)`, if any. */
  getWorkspaceMembershipArc(workspaceIdtf: string, memberId: string): MembershipArcRecord | undefined {
    return this.workspaceMembershipArcs.get(compositeKey(workspaceIdtf, memberId));
  }

  /** Removes and returns the tracked workspace membership arc for `(workspaceIdtf, memberId)`. */
  deleteWorkspaceMembershipArc(workspaceIdtf: string, memberId: string): MembershipArcRecord | undefined {
    const key = compositeKey(workspaceIdtf, memberId);
    const prev = this.workspaceMembershipArcs.get(key);
    if (prev === undefined) return undefined;
    this.workspaceMembershipArcs.delete(key);
    this.untrackAuxAddr(prev.arcAddr);
    this.removeSecondaryIndex(this.workspaceIdtfsByMember, memberId, workspaceIdtf);
    return prev;
  }

  /** Returns all tracked workspace membership arcs for `memberId` (`workspaceIdtf -> record`). */
  getWorkspaceMembershipsForMember(memberId: string): ReadonlyMap<string, MembershipArcRecord> {
    const result = new Map<string, MembershipArcRecord>();
    const workspaces = this.workspaceIdtfsByMember.get(memberId);
    if (workspaces === undefined) return result;
    for (const workspaceIdtf of workspaces) {
      const rec = this.workspaceMembershipArcs.get(compositeKey(workspaceIdtf, memberId));
      if (rec !== undefined) result.set(workspaceIdtf, rec);
    }
    return result;
  }

  /* ----------------------------------------------------- Main Identifiers (`nrel_main_idtf`) */

  /** Records or updates the 4 auxiliary addresses for `(elementId, lang)` `nrel_main_idtf`. */
  setMainIdtfRecord(elementId: string, lang: string, record: MainIdtfAuxRecord): void {
    const key = compositeKey(elementId, lang);
    const prev = this.mainIdtfRecords.get(key);
    if (prev !== undefined) {
      this.untrackMainIdtfAddrs(prev);
    }
    this.mainIdtfRecords.set(key, record);
    this.trackMainIdtfAddrs(record);
    this.addSecondaryIndex(this.mainIdtfLangsByElement, elementId, lang);
  }

  /** Returns the tracked `nrel_main_idtf` record for `(elementId, lang)`, if any. */
  getMainIdtfRecord(elementId: string, lang: string): MainIdtfAuxRecord | undefined {
    return this.mainIdtfRecords.get(compositeKey(elementId, lang));
  }

  /** Removes and returns the tracked `nrel_main_idtf` record for `(elementId, lang)`. */
  deleteMainIdtfRecord(elementId: string, lang: string): MainIdtfAuxRecord | undefined {
    const key = compositeKey(elementId, lang);
    const prev = this.mainIdtfRecords.get(key);
    if (prev === undefined) return undefined;
    this.mainIdtfRecords.delete(key);
    this.untrackMainIdtfAddrs(prev);
    this.removeSecondaryIndex(this.mainIdtfLangsByElement, elementId, lang);
    return prev;
  }

  /** Returns all tracked `nrel_main_idtf` records for `elementId` (`lang -> record`). */
  getMainIdtfRecordsForElement(elementId: string): ReadonlyMap<string, MainIdtfAuxRecord> {
    const result = new Map<string, MainIdtfAuxRecord>();
    const langs = this.mainIdtfLangsByElement.get(elementId);
    if (langs === undefined) return result;
    for (const lang of langs) {
      const rec = this.mainIdtfRecords.get(compositeKey(elementId, lang));
      if (rec !== undefined) result.set(lang, rec);
    }
    return result;
  }

  /* ----------------------------------------------------- System Identifiers (`nrel_system_identifier`) */

  /** Records or updates the 3 auxiliary addresses for `elementId`'s `nrel_system_identifier`. */
  setSystemIdtfRecord(elementId: string, record: SystemIdtfAuxRecord): void {
    const prev = this.systemIdtfRecords.get(elementId);
    if (prev !== undefined) {
      this.untrackSystemIdtfAddrs(prev);
    }
    this.systemIdtfRecords.set(elementId, record);
    this.trackSystemIdtfAddrs(record);
  }

  /** Returns the tracked `nrel_system_identifier` record for `elementId`, if any. */
  getSystemIdtfRecord(elementId: string): SystemIdtfAuxRecord | undefined {
    return this.systemIdtfRecords.get(elementId);
  }

  /** Removes and returns the tracked `nrel_system_identifier` record for `elementId`. */
  deleteSystemIdtfRecord(elementId: string): SystemIdtfAuxRecord | undefined {
    const prev = this.systemIdtfRecords.get(elementId);
    if (prev === undefined) return undefined;
    this.systemIdtfRecords.delete(elementId);
    this.untrackSystemIdtfAddrs(prev);
    return prev;
  }

  /* ----------------------------------------------------- Link Formats (`nrel_format`) */

  /** Records or updates the `nrel_format` auxiliary arcs for a link `elementId`. */
  setFormatRecord(elementId: string, record: FormatAuxRecord): void {
    const prev = this.formatRecords.get(elementId);
    if (prev !== undefined) {
      this.untrackAuxAddr(prev.commonArcAddr);
      this.untrackAuxAddr(prev.nrelArcAddr);
    }
    this.formatRecords.set(elementId, record);
    this.trackAuxAddr(record.commonArcAddr);
    this.trackAuxAddr(record.nrelArcAddr);
  }

  /** Returns the tracked `nrel_format` record for `elementId`, if any. */
  getFormatRecord(elementId: string): FormatAuxRecord | undefined {
    return this.formatRecords.get(elementId);
  }

  /** Removes and returns the tracked `nrel_format` record for `elementId`. */
  deleteFormatRecord(elementId: string): FormatAuxRecord | undefined {
    const prev = this.formatRecords.get(elementId);
    if (prev === undefined) return undefined;
    this.formatRecords.delete(elementId);
    this.untrackAuxAddr(prev.commonArcAddr);
    this.untrackAuxAddr(prev.nrelArcAddr);
    return prev;
  }

  /* ----------------------------------------------------- Reused KB Keynodes */

  /** Records a pre-existing KB keynode reused for `elementId` so re-pushes do not erase it on type mismatch. */
  setReusedKeynode(elementId: string, record: ReusedKeynodeRecord): void {
    this.reusedKeynodes.set(elementId, record);
  }

  /** Returns the reused KB keynode record for `elementId`, if any. */
  getReusedKeynode(elementId: string): ReusedKeynodeRecord | undefined {
    return this.reusedKeynodes.get(elementId);
  }

  /** Removes the reused KB keynode record for `elementId`. */
  deleteReusedKeynode(elementId: string): void {
    this.reusedKeynodes.delete(elementId);
  }

  /* ----------------------------------------------------- Undo Tombstones */

  /** Marks positive `ScAddr`s as erased on the server so resurrected local elements create fresh addresses. */
  markErased(addrs: Iterable<ScAddr>): void {
    for (const addr of addrs) {
      if (Number.isInteger(addr) && addr > 0) {
        this.erasedAddrs.add(addr);
      }
    }
  }

  /** Returns `true` when `addr` is a recorded server tombstone (unsafe to update/delete again). */
  isErased(addr: ScAddr | undefined): boolean {
    return addr !== undefined && this.erasedAddrs.has(addr);
  }

  /** Removes a tombstone entry (rare; used only if an address is explicitly verified alive). */
  unmarkErased(addr: ScAddr): void {
    this.erasedAddrs.delete(addr);
  }

  /** Read-only view of all recorded tombstones in the current session. */
  getErasedAddrs(): ReadonlySet<ScAddr> {
    return this.erasedAddrs;
  }

  /* ----------------------------------------------------- Lifecycle & Queries */

  /**
   * Collects all distinct positive auxiliary `ScAddr`s owned by `elementId` without mutating the ledger.
   * Allows callers to execute `delete_elements` RPCs before committing ledger removals.
   */
  collectElementAuxAddrs(elementId: string): ScAddr[] {
    const collected = new Set<ScAddr>();
    for (const rec of this.getMainIdtfRecordsForElement(elementId).values()) {
      addPositiveAddr(collected, rec.nrelArcAddr);
      addPositiveAddr(collected, rec.langArcAddr);
      addPositiveAddr(collected, rec.commonArcAddr);
      addPositiveAddr(collected, rec.linkAddr);
    }
    const sysRec = this.systemIdtfRecords.get(elementId);
    if (sysRec !== undefined) {
      addPositiveAddr(collected, sysRec.nrelArcAddr);
      addPositiveAddr(collected, sysRec.commonArcAddr);
      addPositiveAddr(collected, sysRec.linkAddr);
    }
    const fmtRec = this.formatRecords.get(elementId);
    if (fmtRec !== undefined) {
      addPositiveAddr(collected, fmtRec.nrelArcAddr);
      addPositiveAddr(collected, fmtRec.commonArcAddr);
    }
    for (const rec of this.getContourMembershipsForMember(elementId).values()) addPositiveAddr(collected, rec.arcAddr);
    for (const rec of this.getContourMembershipsForContour(elementId).values()) addPositiveAddr(collected, rec.arcAddr);
    for (const rec of this.getWorkspaceMembershipsForMember(elementId).values())
      addPositiveAddr(collected, rec.arcAddr);
    return [...collected];
  }

  /**
   * Removes all auxiliary records owned by `elementId` (mainIdtfs, systemIdtf, format,
   * contour memberships as member or contour, workspace memberships, and reused keynode mark)
   * and returns all distinct positive auxiliary `ScAddr`s that belonged to it.
   */
  removeElement(elementId: string): ScAddr[] {
    const collected = this.collectElementAuxAddrs(elementId);
    for (const lang of [...(this.mainIdtfLangsByElement.get(elementId) ?? [])]) {
      this.deleteMainIdtfRecord(elementId, lang);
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
    this.systemIdtfRecords.clear();
    this.formatRecords.clear();
    this.reusedKeynodes.clear();
    this.erasedAddrs.clear();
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

  private trackMainIdtfAddrs(rec: MainIdtfAuxRecord): void {
    this.trackAuxAddr(rec.linkAddr);
    this.trackAuxAddr(rec.commonArcAddr);
    this.trackAuxAddr(rec.nrelArcAddr);
    this.trackAuxAddr(rec.langArcAddr);
  }

  private untrackMainIdtfAddrs(rec: MainIdtfAuxRecord): void {
    this.untrackAuxAddr(rec.linkAddr);
    this.untrackAuxAddr(rec.commonArcAddr);
    this.untrackAuxAddr(rec.nrelArcAddr);
    this.untrackAuxAddr(rec.langArcAddr);
  }

  private trackSystemIdtfAddrs(rec: SystemIdtfAuxRecord): void {
    this.trackAuxAddr(rec.linkAddr);
    this.trackAuxAddr(rec.commonArcAddr);
    this.trackAuxAddr(rec.nrelArcAddr);
  }

  private untrackSystemIdtfAddrs(rec: SystemIdtfAuxRecord): void {
    this.untrackAuxAddr(rec.linkAddr);
    this.untrackAuxAddr(rec.commonArcAddr);
    this.untrackAuxAddr(rec.nrelArcAddr);
  }

  private trackAuxAddr(addr: ScAddr): void {
    if (!Number.isInteger(addr) || addr <= 0) return;
    this.auxAddrCounts.set(addr, (this.auxAddrCounts.get(addr) ?? 0) + 1);
  }

  private untrackAuxAddr(addr: ScAddr): void {
    if (!Number.isInteger(addr) || addr <= 0) return;
    const next = (this.auxAddrCounts.get(addr) ?? 0) - 1;
    if (next <= 0) {
      this.auxAddrCounts.delete(addr);
    } else {
      this.auxAddrCounts.set(addr, next);
    }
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
