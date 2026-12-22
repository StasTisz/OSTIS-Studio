/*
 * Public option/event types and tracked-projection state store extracted from `syncEngine.ts`
 * to keep every `src/ostis/` module cleanly <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { NO_PARENT } from '../core/document.ts';
import type {
  ScAddr,
  ScConnectionStatus,
  ScConnectionStatusListener,
  ScMemoryDelta,
  ScMemoryDeltaListener,
  ScMemoryPushOptions,
  ScMemorySyncReport,
  SemanticDocumentProjection,
  SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import { ActionRunner } from './actionRunner.ts';
import { AuxAddrLedger } from './auxAddrLedger.ts';
import { EchoSuppressor } from './echoSuppressor.ts';
import { EventBridge, type EventBridgeTrackedContext } from './eventBridge.ts';
import { GraphPuller } from './graphPuller.ts';
import type { PullOptions } from './graphPullHelpers.ts';
import { GraphPusher } from './graphPusher.ts';
import { KeynodeCache } from './keynodeCache.ts';
import { ScProtocolClient } from './protocolClient.ts';
import { notifyListeners } from './transportHelpers.ts';
import { WsTransport } from './wsTransport.ts';
import {
  ScServerError,
  type OstisScheduler,
  type ScRpcCallOptions,
  type WebSocketFactory,
  type WsTransportOptions,
} from './types.ts';

/** Reason why all bound `ScAddr`s must be unbound from the host `ScgDocument`. */
export type ScSessionResetReason = 'server_restarted' | 'endpoint_changed';

/** Notification emitted when a server restart or endpoint change invalidates all bound `ScAddr`s. */
export interface ScSessionResetEvent {
  readonly reason: ScSessionResetReason;
  readonly clearedElementIds: readonly string[];
  readonly message: string;
}

/** Listener notified when bound `ScAddr`s become invalid (host should invoke `unbindScAddrs()`). */
export type ScSessionResetListener = (event: ScSessionResetEvent) => void;

/** Extended push options accepted by `OstisSyncEngine.pushProjection` and `applyDelta`. */
export interface OstisPushOptions extends ScMemoryPushOptions, ScRpcCallOptions {
  readonly projection?: SemanticDocumentProjection;
  readonly previousProjection?: SemanticDocumentProjection;
  readonly knownAddrsById?: ReadonlyMap<string, ScAddr>;
}

/** Extended pull options accepted by `OstisSyncEngine` pull methods. */
export interface OstisPullOptions extends PullOptions {
  /** Automatically reconcile live `EventBridge` watches for pulled elements (default follows `autoWatch`). */
  readonly watch?: boolean;
}

/** Options for `OstisSyncEngine.trackProjection`. */
export interface OstisTrackProjectionOptions extends ScRpcCallOptions {
  /** Also clear `extraWatchedStructures` before reconciling watches (C8). */
  readonly clearExtraWatchedStructures?: boolean;
  /** Optional extra structure addr to keep watched when `clearExtraWatchedStructures` is true (e.g. freshly replaced pull). */
  readonly keepExtraStructureAddr?: ScAddr;
  /** Pause or resume live `workspace` structure event subscriptions (C8). */
  readonly pauseWorkspaceWatch?: boolean;
}

/** Configuration options for `OstisSyncEngine`. */
export interface OstisSyncEngineOptions {
  readonly webSocketFactory: WebSocketFactory;
  /** Default workspace `sc_node_structure` system identifier (default `'ostis_studio_workspace'`). */
  readonly workspaceIdtf?: string;
  /** Optional `WsTransport` tuning (timeouts, backoff, handshake retries, autoReconnect). */
  readonly transportOptions?: Omit<WsTransportOptions, 'webSocketFactory' | 'scheduler' | 'onProtocolError'>;
  /** Shared deterministic clock/timer/random scheduler for transport, echo suppressor, and event batching. */
  readonly scheduler?: OstisScheduler;
  /** Echo signature TTL in ms (default `5_000`). */
  readonly echoTtlMs?: number;
  /** Micro-batch debounce delay in ms (default `120`; smooths `BeforeChangeLinkContent`). */
  readonly eventBatchDelayMs?: number;
  /** Maximum batch wait cap in ms (default `600`). */
  readonly eventMaxBatchWaitMs?: number;
  /** Automatically maintain live `ScEvent` subscriptions for workspace & tracked elements (default `true`). */
  readonly autoWatch?: boolean;
  /** Also subscribe to `AfterGenerateConnector`/`BeforeEraseConnector` on non-contour tracked elements (default `false`). */
  readonly watchElementConnectors?: boolean;
  /** Allocate an ephemeral RAM nonce link on connect for reliable server-restart detection (default `true`). */
  readonly establishSessionMarker?: boolean;
  /** Max concurrent hydration RPCs for `GraphPuller` (default `16`). */
  readonly pullConcurrency?: number;
  /** Non-fatal protocol, hydration, or reconnect error sink. */
  readonly onProtocolError?: (error: ScServerError) => void;
}

/** Builds a `SemanticDocumentProjection` wrapper around a canonical element map. */
export function buildProjectionFromMap(
  elements: ReadonlyMap<string, SemanticElementProjection>,
): SemanticDocumentProjection {
  const canonicalIdByElementId = new Map<string, string>();
  for (const id of elements.keys()) {
    canonicalIdByElementId.set(id, id);
  }
  return {
    elements: new Map(elements),
    canonicalIdByElementId,
    busOwnerByBusId: new Map(),
  };
}

/**
 * Bidirectional `localId <-> ScAddr` projection state maintained by `OstisSyncEngine`
 * across pulls, pushes, incoming `ScEvent` deltas, and reconnect liveness checks.
 */
export class TrackedProjectionStore {
  readonly elementsById = new Map<string, SemanticElementProjection>();
  readonly idByAddr = new Map<ScAddr, string>();

  /** Returns all tracked canonical element IDs. */
  elementIds(): string[] {
    return [...this.elementsById.keys()];
  }

  /** Returns all currently bound `(id, scAddr)` pairs. */
  boundEntries(): Array<{ readonly id: string; readonly addr: ScAddr }> {
    const out: Array<{ readonly id: string; readonly addr: ScAddr }> = [];
    for (const [id, el] of this.elementsById) {
      if (el.scAddr !== undefined && el.scAddr > 0) out.push({ id, addr: el.scAddr });
    }
    return out;
  }

  /** Builds a `localId -> ScAddr` map for `GraphPusher` `knownAddrsById`. */
  buildKnownAddrsById(): Map<string, ScAddr> {
    const out = new Map<string, ScAddr>();
    for (const [id, el] of this.elementsById) {
      if (el.scAddr !== undefined && el.scAddr > 0) out.set(id, el.scAddr);
    }
    return out;
  }

  /** Snapshots the current tracked elements as a `SemanticDocumentProjection`. */
  buildProjectionSnapshot(): SemanticDocumentProjection {
    return buildProjectionFromMap(this.elementsById);
  }

  /** Applies `delta` onto `previous` to synthesize a target projection when callers omit `options.projection`. */
  synthesizeTargetProjection(previous: SemanticDocumentProjection, delta: ScMemoryDelta): SemanticDocumentProjection {
    const next = new Map<string, SemanticElementProjection>(previous.elements);
    for (const id of delta.deletedIds) next.delete(id);
    for (const el of delta.created) next.set(el.id, el);
    for (const el of delta.updated) next.set(el.id, el);
    return buildProjectionFromMap(next);
  }

  /** Replaces all tracked elements with `projection`. */
  replaceWith(projection: SemanticDocumentProjection): void {
    this.elementsById.clear();
    this.idByAddr.clear();
    this.mergeProjection(projection);
  }

  /** Merges pulled elements into the bidirectional index, maintaining 1-to-1 `ScAddr` consistency. */
  mergeProjection(projection: SemanticDocumentProjection): void {
    for (const el of projection.elements.values()) {
      this.upsertElement(el);
    }
  }

  /** Commits a successfully pushed projection and newly assigned `ScAddr`s into the tracked index. */
  commitPushed(
    projection: SemanticDocumentProjection,
    report: ScMemorySyncReport,
    explicitDeletedIds?: readonly string[],
  ): void {
    if (explicitDeletedIds !== undefined) {
      for (const delId of explicitDeletedIds) {
        this.deleteById(delId);
      }
    }
    for (const [id, el] of projection.elements) {
      const assigned = report.assignedAddrs.get(id);
      const effectiveAddr = assigned ?? el.scAddr ?? this.elementsById.get(id)?.scAddr;
      const nextEl: SemanticElementProjection =
        effectiveAddr !== undefined && effectiveAddr > 0 ? { ...el, scAddr: effectiveAddr } : el;
      this.upsertElement(nextEl);
    }
  }

  /** Applies an emitted incoming `ScMemoryDelta`; returns `true` when watchable topology changed. */
  applyIncomingDelta(delta: ScMemoryDelta): boolean {
    let changed = false;
    for (const delId of delta.deletedIds) {
      if (this.deleteById(delId)) changed = true;
    }
    for (const el of delta.created) {
      this.upsertElement(el);
      changed = true;
    }
    for (const el of delta.updated) {
      this.upsertElement(el);
      changed = true;
    }
    return changed;
  }

  /** Removes a single element by local ID; returns `true` if it was tracked. */
  deleteById(id: string): boolean {
    const prev = this.elementsById.get(id);
    if (prev === undefined) return false;
    if (prev.scAddr !== undefined && this.idByAddr.get(prev.scAddr) === id) {
      this.idByAddr.delete(prev.scAddr);
    }
    this.elementsById.delete(id);
    return true;
  }

  /** Removes references to deleted contour IDs from surviving tracked elements and returns updated entries. */
  detachDeletedContours(deletedIds: ReadonlySet<string>): SemanticElementProjection[] {
    if (deletedIds.size === 0) return [];
    const updated: SemanticElementProjection[] = [];
    for (const [id, el] of this.elementsById) {
      const parentDeleted = el.parentId !== NO_PARENT && deletedIds.has(el.parentId);
      const hasDeletedMember = el.memberContourIds?.some((cid) => deletedIds.has(cid)) === true;
      if (!parentDeleted && !hasDeletedMember) continue;
      const nextContours = el.memberContourIds?.filter((cid) => !deletedIds.has(cid));
      const nextParentId = parentDeleted
        ? nextContours !== undefined && nextContours.length > 0
          ? nextContours[0]!
          : NO_PARENT
        : el.parentId;
      const { memberContourIds: _prev, ...rest } = el;
      void _prev;
      const nextEl: SemanticElementProjection = {
        ...rest,
        parentId: nextParentId,
        ...(nextContours !== undefined && nextContours.length > 0 ? { memberContourIds: nextContours } : {}),
      };
      this.elementsById.set(id, nextEl);
      updated.push(nextEl);
    }
    return updated;
  }

  /** Clears all tracked elements and returns the previously tracked element IDs. */
  clear(): string[] {
    const ids = [...this.elementsById.keys()];
    this.elementsById.clear();
    this.idByAddr.clear();
    return ids;
  }

  private upsertElement(el: SemanticElementProjection): void {
    const prevAddr = this.elementsById.get(el.id)?.scAddr;
    if (prevAddr !== undefined && prevAddr !== el.scAddr && this.idByAddr.get(prevAddr) === el.id) {
      this.idByAddr.delete(prevAddr);
    }
    if (el.scAddr !== undefined && el.scAddr > 0) {
      const prevOwnerId = this.idByAddr.get(el.scAddr);
      if (prevOwnerId !== undefined && prevOwnerId !== el.id) {
        const prevOwner = this.elementsById.get(prevOwnerId);
        if (prevOwner !== undefined) {
          const { scAddr: _stripped, ...withoutAddr } = prevOwner;
          void _stripped;
          this.elementsById.set(prevOwnerId, withoutAddr);
        }
      }
      this.idByAddr.set(el.scAddr, el.id);
    }
    this.elementsById.set(el.id, el);
  }
}

/** Isolated listener registry for `OstisSyncEngine` status, delta, session-reset, and error streams. */
export class SyncEngineEventHub {
  private readonly deltas = new Set<ScMemoryDeltaListener>();
  private readonly statuses = new Set<ScConnectionStatusListener>();
  private readonly resets = new Set<ScSessionResetListener>();
  private readonly errors = new Set<(error: ScServerError) => void>();
  private readonly onProtocolError?: (error: ScServerError) => void;

  constructor(onProtocolError?: (error: ScServerError) => void) {
    this.onProtocolError = onProtocolError;
  }

  subscribeDelta(listener: ScMemoryDeltaListener): () => void {
    this.deltas.add(listener);
    return () => this.deltas.delete(listener);
  }

  subscribeStatus(listener: ScConnectionStatusListener): () => void {
    this.statuses.add(listener);
    return () => this.statuses.delete(listener);
  }

  subscribeSessionReset(listener: ScSessionResetListener): () => void {
    this.resets.add(listener);
    return () => this.resets.delete(listener);
  }

  subscribeError(listener: (error: ScServerError) => void): () => void {
    this.errors.add(listener);
    return () => this.errors.delete(listener);
  }

  emitDelta(delta: ScMemoryDelta): void {
    notifyListeners(this.deltas, delta, (err) => this.emitError(err));
  }

  emitStatus(status: ScConnectionStatus): void {
    notifyListeners(this.statuses, status, (err) => this.emitError(err));
  }

  emitSessionReset(reason: ScSessionResetReason, clearedElementIds: readonly string[], message: string): void {
    notifyListeners(this.resets, { reason, clearedElementIds, message }, (err) => this.emitError(err));
  }

  emitError(error: ScServerError): void {
    if (this.onProtocolError !== undefined) {
      try {
        this.onProtocolError(error);
      } catch (err) {
        void err;
      }
    }
    notifyListeners(this.errors, error);
  }

  emitWrappedError(op: string, err: unknown): void {
    this.emitError(err instanceof ScServerError ? err : new ScServerError('RPC_ERROR', `${op} failed`, { cause: err }));
  }

  clear(): void {
    this.deltas.clear();
    this.statuses.clear();
    this.resets.clear();
    this.errors.clear();
  }
}

/** Instantiates the core Stage 2 protocol, cache, pull/push, echo, action runner, and event bridge subsystems. */
export function createSyncEngineSubsystems(
  options: OstisSyncEngineOptions,
  scheduler: OstisScheduler,
  hub: SyncEngineEventHub,
  bridgeHooks: {
    readonly getTrackedContext: () => EventBridgeTrackedContext;
    readonly onDeltaEmitted: (delta: ScMemoryDelta) => void;
    readonly onWatchedStructureErased: (addrs: readonly ScAddr[]) => void;
    readonly onOrphanedEventId?: (eventId: number) => void;
  },
) {
  const transport = new WsTransport({
    ...options.transportOptions,
    webSocketFactory: options.webSocketFactory,
    scheduler,
    onProtocolError: (err) => hub.emitError(err),
  });
  const client = new ScProtocolClient(transport);
  const keynodes = new KeynodeCache(client);
  const ledger = new AuxAddrLedger();
  const puller = new GraphPuller(client, keynodes, { concurrency: options.pullConcurrency });
  const pusher = new GraphPusher(client, keynodes, ledger);
  const echoSuppressor = new EchoSuppressor({ ttlMs: options.echoTtlMs, scheduler });
  const actionRunner = new ActionRunner(client, keynodes, puller, {
    scheduler,
    subscribeStatus: (listener) => transport.subscribeStatus(listener),
    ...(bridgeHooks.onOrphanedEventId !== undefined ? { onOrphanedEventId: bridgeHooks.onOrphanedEventId } : {}),
  });
  const eventBridge = new EventBridge(client, puller, echoSuppressor, ledger, {
    batchDelayMs: options.eventBatchDelayMs,
    maxBatchWaitMs: options.eventMaxBatchWaitMs,
    scheduler,
    getTrackedContext: bridgeHooks.getTrackedContext,
    onDeltaEmitted: bridgeHooks.onDeltaEmitted,
    onWatchedStructureErased: bridgeHooks.onWatchedStructureErased,
    onError: (err) => hub.emitError(err),
  });
  return { transport, client, keynodes, ledger, puller, pusher, echoSuppressor, actionRunner, eventBridge };
}

/** Mutable workspace & extra watched-structure state owned by `OstisSyncEngine`. */
export class WorkspaceWatchState {
  idtf: string;
  addr: ScAddr | null = null;
  paused = false;
  seq = 0;
  isolationEpoch = 0;
  watchPromise: Promise<void> | null = null;
  readonly extraStructures = new Set<ScAddr>();

  constructor(initialIdtf: string) {
    this.idtf = initialIdtf;
  }

  updateAddr(nextAddr: ScAddr | null): void {
    this.seq++;
    this.addr = nextAddr;
  }

  resetSession(): void {
    this.seq++;
    this.isolationEpoch++;
    this.addr = null;
    this.paused = false;
    this.watchPromise = null;
    this.extraStructures.clear();
  }

  clearExtraStructures(eventBridge: EventBridge, keepAddr?: ScAddr): boolean {
    const cleared: ScAddr[] = [];
    for (const addr of this.extraStructures) {
      if (keepAddr !== undefined && addr === keepAddr) continue;
      cleared.push(addr);
    }
    if (cleared.length === 0) return false;
    for (const addr of cleared) this.extraStructures.delete(addr);
    eventBridge.clearWatchedStructures(cleared);
    return true;
  }

  applyTrackOptions(options: OstisTrackProjectionOptions | undefined, eventBridge: EventBridge): boolean {
    let changed = false;
    if (options?.clearExtraWatchedStructures === true) {
      const cleared = this.clearExtraStructures(eventBridge, options.keepExtraStructureAddr);
      if (cleared || options.keepExtraStructureAddr === undefined) this.isolationEpoch++;
      changed = cleared || changed;
    }
    if (options?.pauseWorkspaceWatch !== undefined && this.paused !== options.pauseWorkspaceWatch) {
      this.paused = options.pauseWorkspaceWatch;
      if (options.pauseWorkspaceWatch) {
        this.isolationEpoch++;
        if (this.addr !== null) eventBridge.clearWatchedStructures([this.addr]);
      }
      changed = true;
    }
    return changed;
  }

  pruneErased(erasedAddrs: readonly ScAddr[], eventBridge: EventBridge, keynodes: KeynodeCache): boolean {
    eventBridge.clearWatchedStructures(erasedAddrs);
    let anyChanged = false;
    for (const addr of erasedAddrs) {
      if (this.addr !== null && addr === this.addr) {
        if (this.idtf.length > 0) keynodes.invalidate(this.idtf);
        this.updateAddr(null);
        anyChanged = true;
      }
      if (this.extraStructures.delete(addr)) anyChanged = true;
    }
    return anyChanged;
  }
}
