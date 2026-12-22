/*
 * Headless Stage 2 synchronization engine (`OstisSyncEngine`) implementing `ScMemorySyncPort`.
 * Coordinates transport, protocol client, keynode cache, ledger, puller/pusher, echo suppressor,
 * live `EventBridge`, and reconnect reconciliation without DOM, Node, or React dependencies.
 */

import {
  DEFAULT_WORKSPACE_IDTF,
  type ScAddr,
  type ScConnectionStatus,
  type ScConnectionStatusListener,
  type ScMemoryDelta,
  type ScMemoryDeltaListener,
  type ScMemorySyncPort,
  type ScMemorySyncReport,
  type SemanticDocumentProjection,
} from '../core/ostisBoundary.ts';
import type { ActionClassInfo, ActionRunOptions, ActionRunResult, ListActionClassesOptions } from './actionRunner.ts';
import { executeGuardedAction } from './actionRunnerHelpers.ts';
import { buildDesiredWatches } from './eventBridgeWatches.ts';
import type { KbSearchHit, KbSearchOptions, PullResult, TemplatePullResult } from './graphPuller.ts';
import type { GraphPushOptions } from './graphPusher.ts';
import {
  collectInvalidatedSystemIdtfs,
  connectEngineSession,
  disconnectEngineSession,
  executeCommittedEchoPush,
  executeGuardedPull,
  executeGuardedPullStructure,
  executeWorkspaceWatchRefresh,
  normalizeWorkspaceIdtf,
} from './syncEngineOps.ts';
import { SyncReconnectCoordinator } from './syncEngineReconnect.ts';
import {
  createSyncEngineSubsystems,
  SyncEngineEventHub,
  TrackedProjectionStore,
  WorkspaceWatchState,
  type OstisPullOptions,
  type OstisPushOptions,
  type OstisSyncEngineOptions,
  type OstisTrackProjectionOptions,
  type ScSessionResetListener,
} from './syncEngineState.ts';
import { createDefaultScheduler } from './transportHelpers.ts';
import { ScServerError, type ScRpcCallOptions, type ScTemplateInput, type ScTemplateParams } from './types.ts';
import { isValidScAddr } from './wireValidation.ts';

export type {
  OstisPullOptions,
  OstisPushOptions,
  OstisSyncEngineOptions,
  OstisTrackProjectionOptions,
  ScSessionResetEvent,
  ScSessionResetListener,
  ScSessionResetReason,
} from './syncEngineState.ts';

type SyncEngineSubsystems = ReturnType<typeof createSyncEngineSubsystems>;

/**
 * Full headless Stage 2 synchronization engine implementing `ScMemorySyncPort`.
 * Connects to unmodified `ostis/sc-machine:0.10.2+` over `WebSocketLike` without DOM or UI dependencies.
 */
export class OstisSyncEngine implements ScMemorySyncPort {
  readonly transport: SyncEngineSubsystems['transport'];
  readonly client: SyncEngineSubsystems['client'];
  readonly keynodes: SyncEngineSubsystems['keynodes'];
  readonly ledger: SyncEngineSubsystems['ledger'];
  readonly puller: SyncEngineSubsystems['puller'];
  readonly pusher: SyncEngineSubsystems['pusher'];
  readonly echoSuppressor: SyncEngineSubsystems['echoSuppressor'];
  readonly eventBridge: SyncEngineSubsystems['eventBridge'];
  readonly actionRunner: SyncEngineSubsystems['actionRunner'];

  private readonly autoWatch: boolean;
  private readonly watchElementConnectors: boolean;
  private readonly useSessionMarker: boolean;
  private readonly hub: SyncEngineEventHub;
  private readonly tracked = new TrackedProjectionStore();
  private readonly wsState: WorkspaceWatchState;
  private readonly subs: SyncEngineSubsystems;
  private readonly unsubTransportStatus: () => void;
  private readonly unsubBridgeDelta: () => void;
  private readonly reconnect: SyncReconnectCoordinator;
  private connectionEpoch = 0;
  private connectInFlight: { readonly url: string; readonly promise: Promise<void> } | null = null;
  private sessionReady = false;
  private disposed = false;

  constructor(options: OstisSyncEngineOptions) {
    this.wsState = new WorkspaceWatchState(normalizeWorkspaceIdtf(options.workspaceIdtf ?? DEFAULT_WORKSPACE_IDTF));
    const scheduler = options.scheduler ?? createDefaultScheduler();
    this.autoWatch = options.autoWatch !== false;
    this.watchElementConnectors = options.watchElementConnectors === true;
    this.useSessionMarker = options.establishSessionMarker !== false;
    this.hub = new SyncEngineEventHub(options.onProtocolError);

    const subs = createSyncEngineSubsystems(options, scheduler, this.hub, {
      getTrackedContext: () => ({
        workspaceAddr: this.wsState.paused ? null : this.wsState.addr,
        workspaceIdtf: this.wsState.idtf,
        existingIdByAddr: this.tracked.idByAddr,
        trackedElementsById: this.tracked.elementsById,
        watchedStructureAddrs: this.wsState.extraStructures,
        isolationEpoch: this.wsState.isolationEpoch,
      }),
      onDeltaEmitted: (delta) => this.handleIncomingDeltaCommitted(delta),
      onWatchedStructureErased: (addrs) => this.handleWatchedStructureErased(addrs),
      onOrphanedEventId: (eventId) => this.reconnect.restoreStaleEventIds([eventId]),
    });
    this.subs = subs;
    ({
      transport: this.transport,
      client: this.client,
      keynodes: this.keynodes,
      ledger: this.ledger,
      puller: this.puller,
      pusher: this.pusher,
      echoSuppressor: this.echoSuppressor,
      actionRunner: this.actionRunner,
      eventBridge: this.eventBridge,
    } = subs);

    this.reconnect = new SyncReconnectCoordinator({
      ...subs,
      getConnectionEpoch: () => this.connectionEpoch,
      getWorkspaceAddr: () => this.wsState.addr,
      getWorkspaceIdtf: () => this.wsState.idtf,
      tracked: this.tracked,
      extraWatchedStructures: this.wsState.extraStructures,
      hub: this.hub,
      useSessionMarker: this.useSessionMarker,
      autoWatch: this.autoWatch,
      onResetWorkspace: () => this.wsState.updateAddr(null),
      refreshWorkspaceWatch: () => this.refreshWorkspaceWatch(),
      reconcileWatches: () => this.reconcileWatches(),
    });
    this.unsubTransportStatus = this.transport.subscribeStatus((next) => this.reconnect.handleTransportStatus(next));
    this.unsubBridgeDelta = this.eventBridge.subscribeDelta((delta) => this.hub.emitDelta(delta));
  }

  get status(): ScConnectionStatus {
    return this.transport.status;
  }
  get workspaceIdtf(): string {
    return this.wsState.idtf;
  }
  get workspaceAddr(): ScAddr | null {
    return this.wsState.addr;
  }
  get isWorkspaceWatchPaused(): boolean {
    return this.wsState.paused;
  }
  get endpointUrl(): string | null {
    return this.transport.endpointUrl;
  }

  /** Updates the active workspace `sc_node_structure` system identifier (validates ASCII `ID_SYSTEM`). */
  setWorkspaceIdtf(workspaceIdtf: string): void {
    const trimmed = normalizeWorkspaceIdtf(workspaceIdtf);
    if (trimmed === this.wsState.idtf) return;
    this.wsState.idtf = trimmed;
    this.wsState.updateAddr(trimmed.length > 0 ? (this.keynodes.getCached(trimmed) ?? null) : null);
    if (this.transport.status === 'connected' && this.autoWatch) this.scheduleWorkspaceWatchRefresh();
  }

  subscribeDelta(listener: ScMemoryDeltaListener): () => void {
    return this.hub.subscribeDelta(listener);
  }
  subscribeStatus(listener: ScConnectionStatusListener): () => void {
    return this.hub.subscribeStatus(listener);
  }
  subscribeSessionReset(listener: ScSessionResetListener): () => void {
    return this.hub.subscribeSessionReset(listener);
  }
  subscribeError(listener: (error: ScServerError) => void): () => void {
    return this.hub.subscribeError(listener);
  }

  /** Connects to `endpointUrl`, prefetches core keynodes read-only, sets session marker, and watches workspace. */
  async connect(endpointUrl: string): Promise<void> {
    if (this.disposed) throw new ScServerError('TRANSPORT_CLOSED', 'OstisSyncEngine has been disposed');
    // M1: Deduplicate concurrent `connect(sameUrl)` across both `'connecting'` and prefetch/marker setup.
    if (this.connectInFlight !== null && this.connectInFlight.url === endpointUrl) {
      return this.connectInFlight.promise;
    }
    const previousUrl = this.transport.endpointUrl;
    if (this.transport.status === 'connected' && this.sessionReady && previousUrl === endpointUrl) return;

    const run = connectEngineSession({
      ...this.subs,
      tracked: this.tracked,
      hub: this.hub,
      endpointUrl,
      previousUrl,
      useSessionMarker: this.useSessionMarker,
      autoWatch: this.autoWatch,
      isDisposed: () => this.disposed,
      nextEpoch: () => {
        this.wsState.paused = false;
        return ++this.connectionEpoch;
      },
      isActiveEpoch: (epoch) => epoch === this.connectionEpoch,
      refreshWorkspaceWatch: () => this.refreshWorkspaceWatch(),
      disconnectBeforeConnect: () => this.disconnect(),
      takePendingOrphanEventIds: () => this.reconnect.takeStaleEventIds(),
      restoreOrphanEventIds: (ids) => this.reconnect.restoreStaleEventIds(ids),
      destroyEvents: (ids) => this.client.destroyEvents(ids),
    })
      .then((stillActive) => {
        if (stillActive) this.sessionReady = true;
      })
      .finally(() => {
        if (this.connectInFlight?.promise === run) this.connectInFlight = null;
      });
    this.connectInFlight = { url: endpointUrl, promise: run };
    return run;
  }

  /**
   * Cleanly destroys all server-side `ScEvent` subscriptions, releases the ephemeral session marker,
   * clears local caches/timers, and closes the WebSocket transport.
   */
  async disconnect(): Promise<void> {
    this.connectionEpoch++;
    this.sessionReady = false;
    this.connectInFlight = null;
    const staleEventIds = this.reconnect.reset();
    this.wsState.watchPromise = null;
    await disconnectEngineSession({
      ...this.subs,
      tracked: this.tracked,
      hub: this.hub,
      staleEventIds,
      destroyEvents: (ids) => this.client.destroyEvents(ids),
      clearWorkspaceState: () => this.wsState.resetSession(),
    });
  }

  /** Pushes a full `SemanticDocumentProjection` with exact echo suppression and live watch reconciliation. */
  async pushProjection(
    projection: SemanticDocumentProjection,
    options?: OstisPushOptions,
  ): Promise<ScMemorySyncReport> {
    return this.runEchoGuardedPush(projection, options, undefined, (pushOpts) =>
      this.pusher.pushProjection(projection, pushOpts),
    );
  }

  /** Pushes an incremental `ScMemoryDelta` with exact echo suppression and live watch reconciliation. */
  async applyDelta(delta: ScMemoryDelta, options?: OstisPushOptions): Promise<ScMemorySyncReport> {
    const previousProjection = options?.previousProjection ?? this.tracked.buildProjectionSnapshot();
    const targetProjection = options?.projection ?? this.tracked.synthesizeTargetProjection(previousProjection, delta);
    return this.runEchoGuardedPush(targetProjection, { ...options, previousProjection }, delta.deletedIds, (pushOpts) =>
      this.pusher.pushDelta(delta, targetProjection, pushOpts),
    );
  }

  /** Read-only knowledge-base search by `system_idtf` and `nrel_main_idtf`. */
  async searchByText(query: string, options?: KbSearchOptions): Promise<KbSearchHit[]> {
    await this.reconnect.awaitIfActive();
    return this.puller.searchByText(query, options);
  }

  /** Pulls an `sc_node_structure`, updates tracked bindings, and subscribes to live events when enabled. */
  pullStructure(structAddrOrIdtf: ScAddr | string, options?: OstisPullOptions): Promise<PullResult> {
    return executeGuardedPullStructure({
      structAddrOrIdtf,
      activeWorkspaceIdtf: this.wsState.idtf,
      activeWorkspaceAddr: this.wsState.addr,
      options,
      autoWatch: this.autoWatch,
      puller: this.puller,
      extraWatchedStructures: this.wsState.extraStructures,
      eventBridge: this.eventBridge,
      onResumeWorkspaceWatch: () => {
        this.wsState.paused = false;
      },
      onUpdateWorkspaceAddr: (addr) => this.wsState.updateAddr(addr),
      runGuardedPull: (opts, exec, onResult) => this.runGuardedPull(opts, exec, onResult),
    });
  }

  /** Pulls a bounded 1-hop neighborhood, updates tracked bindings, and subscribes when enabled. */
  pullNeighborhood(targetAddrOrIdtf: ScAddr | string, options?: OstisPullOptions): Promise<PullResult> {
    return this.runGuardedPull(options, (pullOpts) => this.puller.pullNeighborhood(targetAddrOrIdtf, pullOpts));
  }

  /** Runs a programmatic or SCs `ScTemplate` search and hydrates matched elements. */
  searchByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: OstisPullOptions,
  ): Promise<TemplatePullResult> {
    return this.runGuardedPull(options, (pullOpts) => this.puller.searchByTemplate(template, params, pullOpts));
  }

  /** Lists discoverable action classes (`action` / `information_action` subclasses) read-only. */
  async listActionClasses(options?: ListActionClassesOptions): Promise<ActionClassInfo[]> {
    await this.reconnect.awaitIfActive();
    return this.actionRunner.listActionClasses(options);
  }

  /** Runs an OSTIS 0.10 `sc-agent` action and optionally pulls its `nrel_result` structure. */
  runAction(actionClassAddrOrIdtf: ScAddr | string, options?: ActionRunOptions): Promise<ActionRunResult> {
    return executeGuardedAction({
      ...this.guardHooks(),
      actionClassAddrOrIdtf,
      options,
      actionRunner: this.actionRunner,
    });
  }

  /** Synchronizes tracked elements with a host projection, optionally clearing extra watches / pausing workspace. */
  async trackProjection(projection: SemanticDocumentProjection, options?: OstisTrackProjectionOptions): Promise<void> {
    const watchConfigChanged = this.wsState.applyTrackOptions(options, this.eventBridge);
    this.tracked.replaceWith(projection);
    if ((this.autoWatch || watchConfigChanged) && this.transport.status === 'connected') {
      await this.reconcileWatches(options);
    }
  }

  /** Removes all explicitly watched extra structures and reconciles server subscriptions (C8). */
  async unwatchAllExtraStructures(options?: ScRpcCallOptions): Promise<void> {
    if (!this.wsState.clearExtraStructures(this.eventBridge)) return;
    if (this.transport.status === 'connected') await this.reconcileWatches(options);
  }

  /** Pauses or resumes live `workspace` event subscriptions without discarding `workspaceIdtf` (C8). */
  async setWorkspaceWatchPaused(paused: boolean, options?: ScRpcCallOptions): Promise<void> {
    if (this.wsState.paused === paused) return;
    this.wsState.paused = paused;
    if (paused) {
      this.wsState.isolationEpoch++;
      if (this.wsState.addr !== null) this.eventBridge.clearWatchedStructures([this.wsState.addr]);
    }
    if (this.transport.status !== 'connected') return;
    if (!paused && this.autoWatch && this.wsState.addr === null && this.wsState.idtf.length > 0) {
      await this.refreshWorkspaceWatch();
    } else {
      await this.reconcileWatches(options);
    }
  }

  /** Explicitly adds a structure `ScAddr` to live watching and reconciles server subscriptions. */
  async watchStructure(structAddr: ScAddr, options?: ScRpcCallOptions): Promise<void> {
    if (!isValidScAddr(structAddr, false)) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `watchStructure requires a positive ScAddr, got ${String(structAddr)}`,
      );
    }
    this.wsState.extraStructures.add(structAddr);
    if (this.transport.status === 'connected') await this.reconcileWatches(options);
  }

  /** Removes a structure `ScAddr` from explicit watching and destroys obsolete subscriptions. */
  async unwatchStructure(structAddr: ScAddr, options?: ScRpcCallOptions): Promise<void> {
    this.wsState.extraStructures.delete(structAddr);
    this.eventBridge.clearWatchedStructures([structAddr]);
    if (this.transport.status === 'connected') await this.reconcileWatches(options);
  }

  /** Reconciles `EventBridge` subscriptions against the current workspace and tracked elements. */
  async reconcileWatches(options?: ScRpcCallOptions): Promise<void> {
    if (this.transport.status !== 'connected') return;
    const desired = buildDesiredWatches({
      workspaceAddr: this.wsState.paused ? null : this.wsState.addr,
      trackedElements: this.tracked.elementsById,
      ledger: this.ledger,
      extraStructureAddrs: this.wsState.extraStructures,
      watchElementConnectors: this.watchElementConnectors,
    });
    await this.eventBridge.reconcileSubscriptions(desired, options);
  }

  /** Awaits any active reconnect/workspace reconciliation, subscription ops, and in-flight hydration. */
  async whenReady(): Promise<void> {
    while (this.reconnect.currentPromise !== null || this.wsState.watchPromise !== null) {
      if (this.reconnect.currentPromise !== null) await this.reconnect.currentPromise;
      if (this.wsState.watchPromise !== null) await this.wsState.watchPromise;
    }
    await this.eventBridge.waitForSubscriptions();
    await this.eventBridge.waitForIdle();
  }

  /** Flushes any pending micro-batched incoming events immediately. */
  async flushPendingEvents(): Promise<void> {
    await this.eventBridge.flushNow();
  }

  /** Cleanly disconnects and permanently detaches all internal subscriptions and listeners. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
    this.unsubTransportStatus();
    this.unsubBridgeDelta();
    this.eventBridge.dispose();
    this.hub.clear();
  }

  private runEchoGuardedPush(
    targetProjection: SemanticDocumentProjection,
    options: OstisPushOptions | undefined,
    explicitDeletedIds: readonly string[] | undefined,
    execute: (pushOpts: GraphPushOptions) => Promise<ScMemorySyncReport>,
  ): Promise<ScMemorySyncReport> {
    return executeCommittedEchoPush({
      ...this.subs,
      ...this.guardHooks(),
      activeWorkspaceIdtf: this.wsState.idtf,
      activeWorkspaceAddr: this.wsState.addr,
      targetProjection,
      options,
      explicitDeletedIds,
      execute,
      onResumeAndUpdateWorkspace: (nextWsAddr) => {
        this.wsState.paused = false;
        if (nextWsAddr !== null) this.wsState.updateAddr(nextWsAddr);
      },
    });
  }

  private guardHooks() {
    return {
      awaitReconnect: () => this.reconnect.awaitIfActive(),
      getEpoch: () => this.connectionEpoch,
      getStatus: () => this.transport.status,
      tracked: this.tracked,
      ledger: this.ledger,
      autoWatch: this.autoWatch,
      reconcileWatches: (opts?: ScRpcCallOptions) => this.reconcileWatches(opts),
    };
  }

  private runGuardedPull<T extends PullResult>(
    options: OstisPullOptions | undefined,
    execute: (pullOpts: OstisPullOptions) => Promise<T>,
    onResult?: (result: T) => void,
  ): Promise<T> {
    return executeGuardedPull({ ...this.guardHooks(), options, execute, onResult });
  }

  private scheduleWorkspaceWatchRefresh(): void {
    const run = this.refreshWorkspaceWatch()
      .catch((err) => this.hub.emitWrappedError('refreshWorkspaceWatch', err))
      .finally(() => {
        if (this.wsState.watchPromise === run) this.wsState.watchPromise = null;
      });
    this.wsState.watchPromise = run;
  }

  private refreshWorkspaceWatch(): Promise<void> {
    const targetIdtf = this.wsState.idtf;
    const epoch = this.connectionEpoch;
    const wsSeq = ++this.wsState.seq;
    return executeWorkspaceWatchRefresh({
      targetIdtf,
      isConnected: () => this.transport.status === 'connected',
      isStillCurrent: () =>
        epoch === this.connectionEpoch && wsSeq === this.wsState.seq && this.wsState.idtf === targetIdtf,
      findKeynode: (idtf) => this.keynodes.findKeynode(idtf),
      setWorkspaceAddr: (addr) => {
        this.wsState.addr = addr;
      },
      reconcileWatches: () => this.reconcileWatches(),
    });
  }

  private handleWatchedStructureErased(erasedAddrs: readonly ScAddr[]): void {
    if (this.wsState.pruneErased(erasedAddrs, this.eventBridge, this.keynodes)) {
      this.triggerBackgroundReconcile(true);
    }
  }

  private handleIncomingDeltaCommitted(delta: ScMemoryDelta): void {
    for (const idtf of collectInvalidatedSystemIdtfs(this.tracked.elementsById, delta)) {
      this.keynodes.invalidate(idtf);
    }
    if (this.tracked.applyIncomingDelta(delta)) this.triggerBackgroundReconcile();
  }

  private triggerBackgroundReconcile(force = false): void {
    if ((force || this.autoWatch) && this.transport.status === 'connected') {
      void this.reconcileWatches().catch((err) => this.hub.emitWrappedError('reconcileWatches', err));
    }
  }
}
