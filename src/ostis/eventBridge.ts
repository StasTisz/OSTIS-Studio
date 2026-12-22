/*
 * Live `ScEvent` subscription manager and micro-batched hydration bridge for Stage 2 (`src/ostis/`).
 * - Deduplicates & serializes `events: create/delete` subscriptions (supporting `eventId === 0`).
 * - Routes every incoming `ScWireEventFrame` through `EchoSuppressor` (never drops parallel agent events).
 * - Coalesces bursts with trailing debounce + max-wait cap (`~120ms` / `600ms`), naturally smoothing
 *   `sc-server@0.10.2` `BeforeChangeLinkContent` timing before `content: get`.
 * - Hydrates batches via `GraphPuller.hydrateAddrs` and emits contour-safe `ScMemoryDelta`s.
 * - Guarantees zero leaked server subscriptions and timers via serialized `destroyAll()` + epoch guards.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, ScMemoryDelta, ScMemoryDeltaListener } from '../core/ostisBoundary.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { EchoSuppressor, ObservedScEvent } from './echoSuppressor.ts';
import { hydrateObservedEventBatch } from './eventBridgeBatch.ts';
import {
  clampBridgeInt,
  collectMissingWatchSpecs,
  createSubscriptionsChunked,
  destroyEventIdsWithOrphanTracking,
  diffActiveWatches,
  emptyTrackedContext,
  pruneDesiredWatchesByStructures,
  pruneWatchedStructureArcsByStructures,
  recordWatchedStructureArc,
  rememberRetiredSub,
  retireSubscriptionsForErasedAddrs,
  type ActiveEventSubscription,
  type DesiredWatchSpec,
  type EventBridgeOptions,
  type EventBridgeTrackedContext,
  type ScEventBridgePort,
  type ScEventHydrationPort,
  type WatchedStructureArcMap,
} from './eventBridgeWatches.ts';
import { createDefaultScheduler, notifyListeners } from './transportHelpers.ts';
import {
  ScServerError,
  type OstisScheduler,
  type OstisTimerHandle,
  type ScRpcCallOptions,
  type ScWireEventFrame,
} from './types.ts';

export type { EventBridgeOptions, EventBridgeTrackedContext, ScEventBridgePort, ScEventHydrationPort };

const DEFAULT_BATCH_DELAY_MS = 120;
const DEFAULT_MAX_BATCH_WAIT_MS = 600;
const DEFAULT_MAX_PENDING_EVENTS = 4_096;

/**
 * Manages live `sc-server` `ScEvent` subscriptions, echo filtering, micro-batched hydration,
 * and leak-free teardown for `OstisSyncEngine`.
 */
export class EventBridge {
  private readonly client: ScEventBridgePort;
  private readonly puller: ScEventHydrationPort;
  private readonly echoSuppressor: EchoSuppressor;
  private readonly ledger: AuxAddrLedger;
  private readonly batchDelayMs: number;
  private readonly maxBatchWaitMs: number;
  private readonly maxPendingEvents: number;
  private readonly scheduler: Pick<OstisScheduler, 'setTimeout' | 'clearTimeout' | 'now'>;
  private readonly getTrackedContext: () => EventBridgeTrackedContext;
  private readonly onDeltaEmitted?: (delta: ScMemoryDelta) => void;
  private readonly onWatchedStructureErased?: (erasedStructureAddrs: readonly ScAddr[]) => void;
  private readonly onError?: (error: ScServerError) => void;

  private readonly unsubWireEvents: () => void;
  private readonly deltaListeners = new Set<ScMemoryDeltaListener>();
  private readonly desiredWatches = new Map<string, DesiredWatchSpec>();
  private readonly activeByKey = new Map<string, ActiveEventSubscription>();
  private readonly activeByEventId = new Map<number, ActiveEventSubscription>();
  private readonly retiredSubSnapshotByEventId = new Map<number, ActiveEventSubscription>();
  private readonly orphanedEventIdsToDestroy = new Set<number>();
  private readonly watchedStructureArcs: WatchedStructureArcMap = new Map();

  private pendingEvents: ObservedScEvent[] = [];
  private pendingHead = 0;
  private batchTimer: OstisTimerHandle | null = null;
  private batchStartedAt: number | null = null;
  private flushing = false;
  private activeFlushPromise: Promise<void> | null = null;

  private subOpQueue: Promise<void> = Promise.resolve();
  private lifecycleEpoch = 0;
  private reconcileSeq = 0;

  constructor(
    client: ScEventBridgePort,
    puller: ScEventHydrationPort,
    echoSuppressor: EchoSuppressor,
    ledger: AuxAddrLedger,
    options?: EventBridgeOptions,
  ) {
    this.client = client;
    this.puller = puller;
    this.echoSuppressor = echoSuppressor;
    this.ledger = ledger;
    this.batchDelayMs = clampBridgeInt(options?.batchDelayMs, DEFAULT_BATCH_DELAY_MS, 0);
    this.maxBatchWaitMs = Math.max(
      this.batchDelayMs,
      clampBridgeInt(options?.maxBatchWaitMs, DEFAULT_MAX_BATCH_WAIT_MS, 0),
    );
    this.maxPendingEvents = clampBridgeInt(options?.maxPendingEvents, DEFAULT_MAX_PENDING_EVENTS, 1);
    this.scheduler = options?.scheduler ?? createDefaultScheduler();
    this.getTrackedContext = options?.getTrackedContext ?? emptyTrackedContext;
    this.onDeltaEmitted = options?.onDeltaEmitted;
    this.onWatchedStructureErased = options?.onWatchedStructureErased;
    this.onError = options?.onError;

    this.unsubWireEvents = this.client.subscribeEvent((frame) => {
      this.handleWireEvent(frame);
    });
  }

  /** Number of currently active server-side `ScEvent` subscriptions tracked by this bridge. */
  get activeSubscriptionCount(): number {
    return this.activeByEventId.size;
  }

  /** Number of non-echo events currently waiting in the micro-batch buffer. */
  get pendingEventCount(): number {
    return this.pendingEvents.length - this.pendingHead;
  }

  /** Number of retired subscription snapshots retained while staged/pending events drain. */
  get retiredSubscriptionCount(): number {
    return this.retiredSubSnapshotByEventId.size;
  }

  /** Seeds known `structAddr -> memberAddr` membership arcs for an extra watched structure. */
  recordWatchedStructureArcs(structAddr: ScAddr, arcByMemberAddr: ReadonlyMap<ScAddr, ScAddr> | undefined): void {
    if (arcByMemberAddr === undefined) return;
    for (const [memberAddr, arcAddr] of arcByMemberAddr) {
      recordWatchedStructureArc(this.watchedStructureArcs, structAddr, memberAddr, arcAddr);
    }
  }

  /** Prunes cached extra-structure membership arcs and desired structure watches for unwatched/paused structures. */
  clearWatchedStructures(structAddrs: readonly ScAddr[]): void {
    pruneWatchedStructureArcsByStructures(this.watchedStructureArcs, structAddrs);
    pruneDesiredWatchesByStructures(this.desiredWatches, structAddrs);
  }

  /** Snapshot of all currently active server subscription IDs (`0` included). */
  getActiveEventIds(): number[] {
    return [...this.activeByEventId.keys()];
  }

  /** Subscribes to hydrated remote `ScMemoryDelta` notifications; returns an unsubscribe callback. */
  subscribeDelta(listener: ScMemoryDeltaListener): () => void {
    this.deltaListeners.add(listener);
    return () => {
      this.deltaListeners.delete(listener);
    };
  }

  /**
   * Reconciles active server subscriptions to match `desired` (diffing creates & deletes),
   * serialized via `subOpQueue` with epoch guards against concurrent `destroyAll()`.
   */
  reconcileSubscriptions(desired: ReadonlyMap<string, DesiredWatchSpec>, options?: ScRpcCallOptions): Promise<void> {
    const desiredSnapshot = new Map(desired);
    const startEpoch = this.lifecycleEpoch;
    const seq = ++this.reconcileSeq;
    return this.enqueueSubOp(async () => {
      if (this.lifecycleEpoch !== startEpoch || seq !== this.reconcileSeq) return;
      this.desiredWatches.clear();
      for (const [k, v] of desiredSnapshot) this.desiredWatches.set(k, v);

      const toDeleteKeys = diffActiveWatches(this.activeByKey, desiredSnapshot);
      const allDeleteIds = new Set<number>(this.orphanedEventIdsToDestroy);
      if (toDeleteKeys.length > 0) {
        const preserveRetired =
          this.pendingEventCount > 0 || this.flushing || this.echoSuppressor.getStats().stagedCount > 0;
        for (const key of toDeleteKeys) {
          const active = this.activeByKey.get(key);
          if (active !== undefined) {
            if (preserveRetired) rememberRetiredSub(this.retiredSubSnapshotByEventId, active, this.maxPendingEvents);
            this.activeByKey.delete(key);
            this.activeByEventId.delete(active.eventId);
            allDeleteIds.add(active.eventId);
          }
        }
      }
      if (allDeleteIds.size > 0) {
        await destroyEventIdsWithOrphanTracking(
          this.client,
          [...allDeleteIds],
          this.orphanedEventIdsToDestroy,
          options,
          (err) => this.reportError('RPC_ERROR', 'Failed to destroy obsolete ScEvent subscriptions', err),
        );
      }

      if (this.lifecycleEpoch !== startEpoch || seq !== this.reconcileSeq) return;
      const toCreateSpecs = collectMissingWatchSpecs(desiredSnapshot, this.activeByKey);
      if (toCreateSpecs.length === 0) return;

      await this.createAndRegisterSpecs(toCreateSpecs, startEpoch, seq, options);
    });
  }

  /**
   * Called by `OstisSyncEngine` immediately after `EchoSuppressor.endMutation()` drains staged
   * non-echo external events so they enter the micro-batch pipeline without delay.
   */
  enqueueReleasedEvents(events: readonly ObservedScEvent[]): void {
    if (events.length === 0) return;
    for (const evt of events) {
      if (this.pendingEvents.length - this.pendingHead >= this.maxPendingEvents) {
        this.pendingHead++;
        if (this.pendingHead >= this.maxPendingEvents) {
          this.pendingEvents = this.pendingEvents.slice(this.pendingHead);
          this.pendingHead = 0;
        }
      }
      this.pendingEvents.push(evt);
    }
    this.scheduleBatchFlush();
  }

  /** Drops retired subscription snapshots once no staged, pending, or flushing events remain (m2). */
  pruneRetiredSubscriptionsIfIdle(): void {
    if (
      !this.flushing &&
      this.pendingEventCount === 0 &&
      this.echoSuppressor.getStats().stagedCount === 0 &&
      this.retiredSubSnapshotByEventId.size > 0
    ) {
      this.retiredSubSnapshotByEventId.clear();
    }
  }

  /**
   * Called when WebSocket drops unexpectedly (`reconnecting`/`error`).
   * Clears local timers, pending events, and active event IDs while keeping `desiredWatches`
   * for `resubscribeAll()`, returning previously active & orphaned server event IDs for cleanup.
   */
  onTransportLost(): number[] {
    this.lifecycleEpoch++;
    this.clearPendingState();
    const staleIds = new Set<number>([...this.activeByEventId.keys(), ...this.orphanedEventIdsToDestroy]);
    this.clearSubscriptionTables(true);
    return [...staleIds];
  }

  /** Recreates server subscriptions for all currently retained `desiredWatches` after reconnect. */
  resubscribeAll(options?: ScRpcCallOptions): Promise<void> {
    const startEpoch = this.lifecycleEpoch;
    return this.enqueueSubOp(async () => {
      if (this.lifecycleEpoch !== startEpoch) return;
      const toCreate = collectMissingWatchSpecs(this.desiredWatches, this.activeByKey);
      if (toCreate.length === 0) return;
      await this.createAndRegisterSpecs(toCreate, startEpoch, undefined, options);
    });
  }

  /** Cancels timers/buffers and clears all desired & active subscriptions locally without sending RPCs. */
  resetLocalState(): void {
    this.lifecycleEpoch++;
    this.clearPendingState();
    this.desiredWatches.clear();
    this.clearSubscriptionTables(true);
  }

  /**
   * Guarantees clean teardown of every server-side `ScEvent` subscription (`events: { delete }`)
   * and clears all timers and buffers. Safe to call concurrently or repeatedly.
   */
  destroyAll(options?: ScRpcCallOptions): Promise<void> {
    this.lifecycleEpoch++;
    this.clearPendingState();
    this.desiredWatches.clear();
    this.watchedStructureArcs.clear();

    return this.enqueueSubOp(async () => {
      const ids = [...new Set<number>([...this.activeByEventId.keys(), ...this.orphanedEventIdsToDestroy])];
      this.clearSubscriptionTables(false);
      await destroyEventIdsWithOrphanTracking(this.client, ids, this.orphanedEventIdsToDestroy, options, (err) =>
        this.reportError('RPC_ERROR', 'Best-effort destroyEvents failed during EventBridge.destroyAll', err),
      );
    });
  }

  /** Awaits any currently queued `events: create/delete` subscription reconciliation operations. */
  async waitForSubscriptions(): Promise<void> {
    await this.subOpQueue;
  }

  /** Awaits any currently running batch hydration pass without cancelling a pending debounce timer. */
  async waitForIdle(): Promise<void> {
    while (this.activeFlushPromise !== null) {
      await this.activeFlushPromise;
    }
  }

  /** Immediately flushes any queued non-echo events and awaits completion of the hydration pass. */
  async flushNow(): Promise<void> {
    while (this.activeFlushPromise !== null || this.pendingEventCount > 0) {
      this.clearBatchTimer();
      this.batchStartedAt = null;
      if (this.activeFlushPromise !== null) {
        await this.activeFlushPromise;
      }
      if (this.pendingEventCount > 0) {
        this.clearBatchTimer();
        this.batchStartedAt = null;
        await this.triggerFlush();
      }
    }
  }

  /** Permanently unsubscribes from the protocol client wire event stream and clears local timers. */
  dispose(): void {
    this.unsubWireEvents();
    this.resetLocalState();
    this.deltaListeners.clear();
  }

  /* ----------------------------------------------------- Internals */

  private handleWireEvent(frame: ScWireEventFrame): void {
    const sub = this.activeByEventId.get(frame.eventId);
    if (sub === undefined) return;

    const observed: ObservedScEvent = {
      eventId: frame.eventId,
      eventType: sub.type,
      subscribedAddr: frame.subscribedAddr,
      connectorAddr: frame.connectorAddr,
      otherAddr: frame.otherAddr,
    };

    const released = this.echoSuppressor.processIncoming(observed);
    if (released.length > 0) {
      this.enqueueReleasedEvents(released);
    } else {
      this.pruneRetiredSubscriptionsIfIdle();
    }
  }

  private scheduleBatchFlush(): void {
    if (this.flushing) return;
    const now = this.scheduler.now();
    if (this.batchStartedAt === null) {
      this.batchStartedAt = now;
    }
    const remainingMax = Math.max(0, this.maxBatchWaitMs - (now - this.batchStartedAt));
    const delayMs = Math.min(this.batchDelayMs, remainingMax);

    this.clearBatchTimer();
    this.batchTimer = this.scheduler.setTimeout(() => {
      this.batchTimer = null;
      this.batchStartedAt = null;
      void this.triggerFlush();
    }, delayMs);
  }

  private clearSubscriptionTables(clearOrphans: boolean): void {
    this.activeByKey.clear();
    this.activeByEventId.clear();
    this.retiredSubSnapshotByEventId.clear();
    this.watchedStructureArcs.clear();
    if (clearOrphans) this.orphanedEventIdsToDestroy.clear();
  }

  private clearPendingState(): void {
    this.clearBatchTimer();
    this.pendingEvents.length = 0;
    this.pendingHead = 0;
    this.batchStartedAt = null;
  }

  private clearBatchTimer(): void {
    if (this.batchTimer !== null) {
      this.scheduler.clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
  }

  private triggerFlush(): Promise<void> {
    if (this.flushing) {
      return this.activeFlushPromise ?? Promise.resolve();
    }
    const run = this.runFlushLoop();
    this.activeFlushPromise = run;
    return run;
  }

  private async runFlushLoop(): Promise<void> {
    this.flushing = true;
    try {
      if (this.pendingEventCount > 0) {
        const startEpoch = this.lifecycleEpoch;
        const batch =
          this.pendingHead === 0
            ? this.pendingEvents.splice(0, this.pendingEvents.length)
            : this.pendingEvents.slice(this.pendingHead);
        this.pendingEvents.length = 0;
        this.pendingHead = 0;
        try {
          const delta = await hydrateObservedEventBatch({
            batch,
            getSubscription: (id) => this.activeByEventId.get(id) ?? this.retiredSubSnapshotByEventId.get(id),
            getTrackedContext: this.getTrackedContext,
            checkElements: (addrs, opts) => this.client.checkElements(addrs, opts),
            puller: this.puller,
            ledger: this.ledger,
            isStale: () => this.lifecycleEpoch !== startEpoch,
            watchedStructureArcs: this.watchedStructureArcs,
            onErasedAddrs: (addrs) =>
              retireSubscriptionsForErasedAddrs({
                erasedAddrs: addrs,
                activeByKey: this.activeByKey,
                activeByEventId: this.activeByEventId,
                retiredByEventId: this.retiredSubSnapshotByEventId,
                orphanedEventIds: this.orphanedEventIdsToDestroy,
                preserveRetired:
                  this.pendingEventCount > 0 || this.flushing || this.echoSuppressor.getStats().stagedCount > 0,
                maxRetired: this.maxPendingEvents,
              }),
            onWatchedStructureErased: this.onWatchedStructureErased,
          });
          if (delta !== null && this.lifecycleEpoch === startEpoch) {
            if (this.onDeltaEmitted !== undefined) {
              try {
                this.onDeltaEmitted(delta);
              } catch (err) {
                this.reportError('PROTOCOL_ERROR', 'EventBridge onDeltaEmitted hook threw', err);
              }
            }
            notifyListeners(this.deltaListeners, delta, this.onError);
          }
        } catch (err) {
          if (this.lifecycleEpoch === startEpoch) {
            this.reportError('RPC_ERROR', 'Failed to hydrate incoming ScEvent batch', err);
          }
        }
      }
    } finally {
      this.flushing = false;
      this.activeFlushPromise = null;
      if (this.pendingEventCount > 0 && this.batchTimer === null) {
        this.scheduleBatchFlush();
      } else {
        this.pruneRetiredSubscriptionsIfIdle();
      }
    }
  }

  private async createAndRegisterSpecs(
    specs: readonly DesiredWatchSpec[],
    startEpoch: number,
    expectedReconcileSeq: number | undefined,
    options?: ScRpcCallOptions,
  ): Promise<void> {
    await createSubscriptionsChunked({
      client: this.client,
      specs,
      isEpochValid: () => this.lifecycleEpoch === startEpoch,
      isSuperseded: () => expectedReconcileSeq !== undefined && expectedReconcileSeq !== this.reconcileSeq,
      register: (spec, eventId) => {
        const record: ActiveEventSubscription = {
          key: spec.key,
          eventId,
          type: spec.type,
          addr: spec.addr,
          role: spec.role,
          ownerAddrs: new Set(spec.ownerAddrs),
        };
        this.activeByKey.set(spec.key, record);
        this.activeByEventId.set(eventId, record);
      },
      rollbackIds: (ids) =>
        destroyEventIdsWithOrphanTracking(this.client, ids, this.orphanedEventIdsToDestroy, options),
      options,
    });
  }

  private enqueueSubOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.subOpQueue.then(fn, fn);
    this.subOpQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private reportError(code: 'RPC_ERROR' | 'PROTOCOL_ERROR', message: string, cause: unknown): void {
    if (this.onError === undefined) return;
    const err = cause instanceof ScServerError ? cause : new ScServerError(code, message, { cause });
    try {
      this.onError(err);
    } catch (sinkErr) {
      void sinkErr;
    }
  }
}
