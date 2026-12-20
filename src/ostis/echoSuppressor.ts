/*
 * Multi-threaded `sc-server@0.10.2` echo suppressor for Stage 2 (`src/ostis/`).
 * Defeats `m_ioThread` vs `m_actionsThread` ordering races where echo `ScEvent` frames can arrive
 * either BEFORE or AFTER the JSON-RPC reply:
 * - Stages incoming events while `inFlightMutations > 0` instead of blindly dropping them.
 * - Matches echoes by exact TTL-scoped `(eventType, subscribedAddr, connectorAddr, otherAddr)`
 *   signatures with per-signature counts (so external agent events on the same elements are NEVER lost).
 * - Handles `sc-machine` 100% immediate `ScAddr` recycling by clearing stale erase expectations on reuse.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type { CreatedConnectorMutation } from './graphPushHelpers.ts';
import { createDefaultScheduler } from './transportHelpers.ts';
import { SC_EVENT_TYPE, type OstisScheduler, type ScEventType } from './types.ts';
import { isValidScAddr } from './wireValidation.ts';

const DEFAULT_TTL_MS = 5_000;
const DEFAULT_MAX_SIGNATURES = 65_536;
const DEFAULT_MAX_STAGED_EVENTS = 4_096;
const IN_FLIGHT_SIGNATURE_HARD_CAP = 262_144;

/** Enriched incoming `ScEvent` pairing the wire frame with its subscription `ScEventType`. */
export interface ObservedScEvent {
  readonly eventId: number;
  readonly eventType: ScEventType;
  readonly subscribedAddr: ScAddr;
  readonly connectorAddr: ScAddr;
  readonly otherAddr: ScAddr;
}

/** Configuration options for `EchoSuppressor`. */
export interface EchoSuppressorOptions {
  /** Lifetime in ms for registered echo signatures (default `5_000`). */
  readonly ttlMs?: number;
  /** Maximum tracked exact/erase signatures before FIFO eviction (default `65_536`). */
  readonly maxSignatures?: number;
  /** Maximum events buffered while mutations are in-flight before oldest-drop protection (default `4_096`). */
  readonly maxStagedEvents?: number;
  /** Injectable clock provider (defaults to global `Date.now`). */
  readonly scheduler?: Pick<OstisScheduler, 'now'>;
}

/** Diagnostic counters exposed by `EchoSuppressor.getStats()`. */
export interface EchoSuppressorStats {
  readonly inFlightMutations: number;
  readonly stagedCount: number;
  readonly exactSignatureCount: number;
  readonly erasedAddrCount: number;
  readonly suppressedTotal: number;
  readonly forwardedTotal: number;
  readonly droppedStagedOverflow: number;
}

interface SignatureEntry {
  count: number;
  expiresAt: number;
}

function resolveBoundedInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function signatureKey(
  eventType: ScEventType,
  subscribedAddr: ScAddr,
  connectorAddr: ScAddr,
  otherAddr: ScAddr,
): string {
  return `${eventType}:${subscribedAddr}:${connectorAddr}:${otherAddr}`;
}

const AFTER_GENERATE_TYPES = new Set<ScEventType>([
  SC_EVENT_TYPE.AfterGenerateConnector,
  SC_EVENT_TYPE.AfterGenerateOutgoingArc,
  SC_EVENT_TYPE.AfterGenerateIncomingArc,
  SC_EVENT_TYPE.AfterGenerateEdge,
]);
const BEFORE_ERASE_CONNECTOR_TYPES = new Set<ScEventType>([
  SC_EVENT_TYPE.BeforeEraseConnector,
  SC_EVENT_TYPE.BeforeEraseOutgoingArc,
  SC_EVENT_TYPE.BeforeEraseIncomingArc,
  SC_EVENT_TYPE.BeforeEraseEdge,
]);

function isAfterGenerateEvent(eventType: ScEventType): boolean {
  return AFTER_GENERATE_TYPES.has(eventType);
}
function isBeforeEraseConnectorEvent(eventType: ScEventType): boolean {
  return BEFORE_ERASE_CONNECTOR_TYPES.has(eventType);
}
function isSingleAddrEvent(eventType: ScEventType): boolean {
  return eventType === SC_EVENT_TYPE.BeforeChangeLinkContent || eventType === SC_EVENT_TYPE.BeforeEraseElement;
}

function trimMapToCap<K>(map: Map<K, unknown>, maxAllowed: number): void {
  while (map.size > maxAllowed) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * In-flight staging buffer + exact TTL signature filter suppressing our own `sc-server` mutation echoes
 * without ever muting concurrent external `ScEvent` notifications from sc-agents or other clients.
 */
export class EchoSuppressor {
  private readonly ttlMs: number;
  private readonly maxSignatures: number;
  private readonly maxStagedEvents: number;
  private readonly clock: Pick<OstisScheduler, 'now'>;

  private nextMutationToken = 1;
  private readonly activeTokens = new Set<number>();
  private stagedEvents: ObservedScEvent[] = [];
  private stagedHead = 0;
  private readonly exactSignatures = new Map<string, SignatureEntry>();
  private readonly erasedAddrExpiries = new Map<ScAddr, number>();
  private readonly pendingRecyclePurge = new Set<ScAddr>();
  private lastPrunedAt = Number.NEGATIVE_INFINITY;

  private suppressedTotal = 0;
  private forwardedTotal = 0;
  private droppedStagedOverflow = 0;

  constructor(options?: EchoSuppressorOptions) {
    this.ttlMs = resolveBoundedInt(options?.ttlMs, DEFAULT_TTL_MS, 1);
    this.maxSignatures = resolveBoundedInt(options?.maxSignatures, DEFAULT_MAX_SIGNATURES, 1);
    this.maxStagedEvents = resolveBoundedInt(options?.maxStagedEvents, DEFAULT_MAX_STAGED_EVENTS, 1);
    this.clock = options?.scheduler ?? createDefaultScheduler();
  }

  /** Number of currently active outbound mutation scopes. */
  get inFlightMutations(): number {
    return this.activeTokens.size;
  }

  /** Opens an in-flight mutation scope; incoming events are staged until all scopes end. */
  beginMutation(): number {
    const token = this.nextMutationToken++;
    this.activeTokens.add(token);
    return token;
  }

  /**
   * Closes a mutation scope (idempotent per token). When the last active scope closes,
   * drains all staged events in FIFO order and returns only genuine non-echo external events.
   */
  endMutation(token: number): ObservedScEvent[] {
    if (!this.activeTokens.delete(token)) return [];
    if (this.activeTokens.size > 0) return [];

    const released: ObservedScEvent[] = [];
    if (this.stagedHead < this.stagedEvents.length) {
      const drained =
        this.stagedHead === 0
          ? this.stagedEvents.splice(0, this.stagedEvents.length)
          : this.stagedEvents.slice(this.stagedHead);
      this.stagedEvents.length = 0;
      this.stagedHead = 0;

      for (const evt of drained) {
        const wasEcho = this.consumeIfEcho(evt);
        if (wasEcho) {
          // m1: Once our own `AfterGenerate*` for a recycled addr is absorbed, immediately purge its stale
          // erase expectation so any subsequent external erase of that recycled addr in the same batch is delivered.
          if (isAfterGenerateEvent(evt.eventType) && this.pendingRecyclePurge.size > 0) {
            if (evt.connectorAddr > 0 && this.pendingRecyclePurge.delete(evt.connectorAddr)) {
              this.purgeRecycledAddr(evt.connectorAddr);
            }
            if (evt.otherAddr > 0 && this.pendingRecyclePurge.delete(evt.otherAddr)) {
              this.purgeRecycledAddr(evt.otherAddr);
            }
          }
        } else {
          this.forwardedTotal++;
          released.push(evt);
        }
      }
    }
    if (this.pendingRecyclePurge.size > 0) {
      for (const addr of this.pendingRecyclePurge) {
        this.purgeRecycledAddr(addr);
      }
      this.pendingRecyclePurge.clear();
    }
    this.trimTablesToMaxSignatures();
    return released;
  }

  /** Clears stale erase expectations for newly created/recycled `ScAddr`s. */
  registerCreatedAddrs(addrs: readonly ScAddr[]): void {
    for (const addr of addrs) {
      if (isValidScAddr(addr, false)) {
        this.scheduleOrPurgeRecycledAddr(addr);
      }
    }
  }

  /**
   * Registers exact `AfterGenerate*` 4-tuple signatures for freshly created connectors
   * (on both endpoints, handling directed arcs and undirected `CommonEdge`s) and clears
   * any stale erase entries for recycled `ScAddr`s.
   */
  registerCreatedConnectors(connectors: readonly CreatedConnectorMutation[]): void {
    if (connectors.length === 0) return;
    const now = this.clock.now();
    const expiresAt = now + this.ttlMs;

    for (const conn of connectors) {
      if (
        !isValidScAddr(conn.connectorAddr, false) ||
        !isValidScAddr(conn.srcAddr, false) ||
        !isValidScAddr(conn.trgAddr, false)
      ) {
        continue;
      }

      this.scheduleOrPurgeRecycledAddr(conn.connectorAddr);
      this.scheduleOrPurgeRecycledAddr(conn.srcAddr);
      this.scheduleOrPurgeRecycledAddr(conn.trgAddr);

      const isUndirected = ScType.from(conn.scType).isCommonEdge();
      const isSelfLoop = conn.srcAddr === conn.trgAddr;
      const addPair = (evType: ScEventType, bothDirs: boolean): void => {
        this.addExactSignature(evType, conn.srcAddr, conn.connectorAddr, conn.trgAddr, expiresAt);
        if (bothDirs && !isSelfLoop) {
          this.addExactSignature(evType, conn.trgAddr, conn.connectorAddr, conn.srcAddr, expiresAt);
        }
      };

      addPair(SC_EVENT_TYPE.AfterGenerateConnector, true);
      if (isUndirected) {
        addPair(SC_EVENT_TYPE.AfterGenerateEdge, true);
      } else {
        addPair(SC_EVENT_TYPE.AfterGenerateOutgoingArc, false);
        this.addExactSignature(
          SC_EVENT_TYPE.AfterGenerateIncomingArc,
          conn.trgAddr,
          conn.connectorAddr,
          conn.srcAddr,
          expiresAt,
        );
      }
    }
  }

  /** Registers exact `BeforeChangeLinkContent` signatures for updated `sc-link` addresses. */
  registerUpdatedLinkAddrs(addrs: readonly ScAddr[]): void {
    if (addrs.length === 0) return;
    const expiresAt = this.clock.now() + this.ttlMs;
    for (const addr of addrs) {
      if (!isValidScAddr(addr, false)) continue;
      this.addExactSignature(SC_EVENT_TYPE.BeforeChangeLinkContent, addr, 0, 0, expiresAt);
    }
  }

  /**
   * Registers `BeforeEraseElement` exact signatures and TTL-scoped erase participants
   * so both direct erasures and `sc-memory` cascade-erased incident connectors are suppressed.
   */
  registerDeletedAddrs(addrs: readonly ScAddr[]): void {
    if (addrs.length === 0) return;
    const expiresAt = this.clock.now() + this.ttlMs;
    for (const addr of addrs) {
      if (!isValidScAddr(addr, false)) continue;
      this.pendingRecyclePurge.delete(addr);
      this.addExactSignature(SC_EVENT_TYPE.BeforeEraseElement, addr, 0, 0, expiresAt);
      this.addErasedParticipant(addr, expiresAt);
    }
  }

  /**
   * Handles one incoming `ObservedScEvent`:
   * - Stages it while `inFlightMutations > 0` (returns `[]`).
   * - Otherwise immediately checks `consumeIfEcho` and returns `[event]` if genuine or `[]` if echo.
   */
  processIncoming(event: ObservedScEvent): ObservedScEvent[] {
    if (this.activeTokens.size > 0) {
      if (this.stagedEvents.length - this.stagedHead >= this.maxStagedEvents) {
        this.stagedHead++;
        this.droppedStagedOverflow++;
        if (this.stagedHead >= this.maxStagedEvents) {
          this.stagedEvents = this.stagedEvents.slice(this.stagedHead);
          this.stagedHead = 0;
        }
      }
      this.stagedEvents.push(event);
      return [];
    }
    if (this.consumeIfEcho(event)) {
      return [];
    }
    this.forwardedTotal++;
    return [event];
  }

  /**
   * Checks whether `event` matches a registered non-expired echo signature.
   * Consumes one expected occurrence on match; clears recycled erase state on genuine `AfterGenerate*`.
   */
  consumeIfEcho(event: ObservedScEvent): boolean {
    const now = this.clock.now();
    const key = isSingleAddrEvent(event.eventType)
      ? signatureKey(event.eventType, event.subscribedAddr, 0, 0)
      : signatureKey(event.eventType, event.subscribedAddr, event.connectorAddr, event.otherAddr);

    const exact = this.exactSignatures.get(key);
    if (exact !== undefined) {
      if (exact.expiresAt < now) {
        this.exactSignatures.delete(key);
      } else if (exact.count > 0) {
        exact.count--;
        if (exact.count <= 0) {
          this.exactSignatures.delete(key);
        }
        this.suppressedTotal++;
        return true;
      }
    }

    if (isBeforeEraseConnectorEvent(event.eventType)) {
      if (
        this.hasLiveErasedParticipant(event.subscribedAddr, now) ||
        this.hasLiveErasedParticipant(event.connectorAddr, now) ||
        this.hasLiveErasedParticipant(event.otherAddr, now)
      ) {
        this.suppressedTotal++;
        return true;
      }
    }

    // External `AfterGenerate*` means `sc-machine` may have recycled a previously deleted `ScAddr`.
    // Purge stale erase/link expectations so subsequent external erases/edits of that recycled addr are NOT swallowed.
    if (isAfterGenerateEvent(event.eventType)) {
      if (event.connectorAddr > 0) this.purgeRecycledAddr(event.connectorAddr);
      if (event.otherAddr > 0) this.purgeRecycledAddr(event.otherAddr);
    }

    return false;
  }

  /** Evicts all expired signatures and erase entries; returns count of removed entries. */
  pruneExpired(): number {
    const now = this.clock.now();
    this.lastPrunedAt = now;
    let removed = 0;
    for (const [key, entry] of this.exactSignatures) {
      if (entry.expiresAt < now) {
        this.exactSignatures.delete(key);
        removed++;
      }
    }
    for (const [addr, expiresAt] of this.erasedAddrExpiries) {
      if (expiresAt < now) {
        this.erasedAddrExpiries.delete(addr);
        removed++;
      }
    }
    return removed;
  }

  /** Resets all active mutation scopes, staged events, and TTL signature tables. */
  reset(): void {
    this.activeTokens.clear();
    this.stagedEvents.length = 0;
    this.stagedHead = 0;
    this.exactSignatures.clear();
    this.erasedAddrExpiries.clear();
    this.pendingRecyclePurge.clear();
    this.lastPrunedAt = Number.NEGATIVE_INFINITY;
  }

  /** Returns diagnostic counters for telemetry and tests. */
  getStats(): EchoSuppressorStats {
    return {
      inFlightMutations: this.activeTokens.size,
      stagedCount: this.stagedEvents.length - this.stagedHead,
      exactSignatureCount: this.exactSignatures.size,
      erasedAddrCount: this.erasedAddrExpiries.size,
      suppressedTotal: this.suppressedTotal,
      forwardedTotal: this.forwardedTotal,
      droppedStagedOverflow: this.droppedStagedOverflow,
    };
  }

  /* ----------------------------------------------------- Internals */

  private effectiveSignatureLimit(): number {
    return this.activeTokens.size > 0
      ? Math.max(this.maxSignatures * 16, IN_FLIGHT_SIGNATURE_HARD_CAP)
      : this.maxSignatures;
  }

  private trimTablesToMaxSignatures(): void {
    trimMapToCap(this.exactSignatures, this.maxSignatures);
    trimMapToCap(this.erasedAddrExpiries, this.maxSignatures);
  }

  private addExactSignature(
    eventType: ScEventType,
    subscribedAddr: ScAddr,
    connectorAddr: ScAddr,
    otherAddr: ScAddr,
    expiresAt: number,
  ): void {
    const now = this.clock.now();
    const key = signatureKey(eventType, subscribedAddr, connectorAddr, otherAddr);
    const existing = this.exactSignatures.get(key);
    if (existing !== undefined && existing.expiresAt >= now) {
      this.exactSignatures.delete(key);
      existing.count++;
      existing.expiresAt = Math.max(existing.expiresAt, expiresAt);
      this.exactSignatures.set(key, existing);
      return;
    }
    if (existing !== undefined) this.exactSignatures.delete(key);
    const limit = this.effectiveSignatureLimit();
    if (this.exactSignatures.size >= limit) {
      if (now > this.lastPrunedAt) this.pruneExpired();
      trimMapToCap(this.exactSignatures, limit - 1);
    }
    this.exactSignatures.set(key, { count: 1, expiresAt });
  }

  private addErasedParticipant(addr: ScAddr, expiresAt: number): void {
    const now = this.clock.now();
    this.erasedAddrExpiries.delete(addr);
    const limit = this.effectiveSignatureLimit();
    if (this.erasedAddrExpiries.size >= limit) {
      if (now > this.lastPrunedAt) this.pruneExpired();
      trimMapToCap(this.erasedAddrExpiries, limit - 1);
    }
    this.erasedAddrExpiries.set(addr, expiresAt);
  }

  private hasLiveErasedParticipant(addr: ScAddr, now: number): boolean {
    if (addr <= 0) return false;
    const expiresAt = this.erasedAddrExpiries.get(addr);
    if (expiresAt === undefined) return false;
    if (expiresAt < now) {
      this.erasedAddrExpiries.delete(addr);
      return false;
    }
    return true;
  }

  private scheduleOrPurgeRecycledAddr(addr: ScAddr): void {
    if (this.activeTokens.size > 0 && this.hasStagedEraseFor(addr)) {
      this.pendingRecyclePurge.add(addr);
      return;
    }
    this.purgeRecycledAddr(addr);
  }

  private hasStagedEraseFor(addr: ScAddr): boolean {
    for (let i = this.stagedHead; i < this.stagedEvents.length; i++) {
      const evt = this.stagedEvents[i]!;
      if (
        (evt.eventType === SC_EVENT_TYPE.BeforeEraseElement || isBeforeEraseConnectorEvent(evt.eventType)) &&
        (evt.subscribedAddr === addr || evt.connectorAddr === addr || evt.otherAddr === addr)
      ) {
        return true;
      }
    }
    return false;
  }

  private purgeRecycledAddr(addr: ScAddr): void {
    this.erasedAddrExpiries.delete(addr);
    this.exactSignatures.delete(signatureKey(SC_EVENT_TYPE.BeforeEraseElement, addr, 0, 0));
    this.exactSignatures.delete(signatureKey(SC_EVENT_TYPE.BeforeChangeLinkContent, addr, 0, 0));
  }
}
