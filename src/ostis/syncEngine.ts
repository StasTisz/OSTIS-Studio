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
import type {
  ActionRunner,
  ActionClassInfo,
  ActionRunOptions,
  ActionRunResult,
  ListActionClassesOptions,
} from './actionRunner.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { EchoSuppressor } from './echoSuppressor.ts';
import type { EventBridge } from './eventBridge.ts';
import { buildDesiredWatches } from './eventBridgeWatches.ts';
import type { GraphPuller, KbSearchHit, KbSearchOptions, PullResult, TemplatePullResult } from './graphPuller.ts';
import type { GraphPusher, GraphPushOptions } from './graphPusher.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import type { ScProtocolClient } from './protocolClient.ts';
import {
  connectEngineSession,
  disconnectEngineSession,
  executeEchoGuardedPush,
  executeGuardedPull,
  normalizeWorkspaceIdtf,
  SyncReconnectCoordinator,
} from './syncEngineReconnect.ts';
import {
  classifyPulledStructureTarget,
  collectInvalidatedSystemIdtfs,
  createSyncEngineSubsystems,
  pruneErasedWatchedStructures,
  resolvePullStructureWorkspaceIdtf,
  SyncEngineEventHub,
  TrackedProjectionStore,
  type OstisPullOptions,
  type OstisPushOptions,
  type OstisSyncEngineOptions,
  type ScSessionResetListener,
} from './syncEngineState.ts';
import { createDefaultScheduler } from './transportHelpers.ts';
import { ScServerError, type ScRpcCallOptions, type ScTemplateInput, type ScTemplateParams } from './types.ts';
import { isValidScAddr } from './wireValidation.ts';
import type { WsTransport } from './wsTransport.ts';

export type {
  OstisPullOptions,
  OstisPushOptions,
  OstisSyncEngineOptions,
  ScSessionResetEvent,
  ScSessionResetListener,
  ScSessionResetReason,
} from './syncEngineState.ts';

/**
 * Full headless Stage 2 synchronization engine implementing `ScMemorySyncPort`.
 * Connects to unmodified `ostis/sc-machine:0.10.2+` over `WebSocketLike` without DOM or UI dependencies.
 */
export class OstisSyncEngine implements ScMemorySyncPort {
  readonly transport: WsTransport;
  readonly client: ScProtocolClient;
  readonly keynodes: KeynodeCache;
  readonly ledger: AuxAddrLedger;
  readonly puller: GraphPuller;
  readonly pusher: GraphPusher;
  readonly echoSuppressor: EchoSuppressor;
  readonly eventBridge: EventBridge;
  readonly actionRunner: ActionRunner;

  private readonly autoWatch: boolean;
  private readonly watchElementConnectors: boolean;
  private readonly useSessionMarker: boolean;
  private readonly hub: SyncEngineEventHub;
  private readonly tracked = new TrackedProjectionStore();
  private readonly extraWatchedStructures = new Set<ScAddr>();

  private _workspaceIdtf: string;
  private _workspaceAddr: ScAddr | null = null;
  private readonly unsubTransportStatus: () => void;
  private readonly unsubBridgeDelta: () => void;
  private readonly reconnect: SyncReconnectCoordinator;
  private connectionEpoch = 0;
  private workspaceSeq = 0;
  private connectInFlight: { readonly url: string; readonly promise: Promise<void> } | null = null;
  private sessionReady = false;
  private workspaceWatchPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: OstisSyncEngineOptions) {
    this._workspaceIdtf = normalizeWorkspaceIdtf(options.workspaceIdtf ?? DEFAULT_WORKSPACE_IDTF);
    const scheduler = options.scheduler ?? createDefaultScheduler();
    this.autoWatch = options.autoWatch !== false;
    this.watchElementConnectors = options.watchElementConnectors === true;
    this.useSessionMarker = options.establishSessionMarker !== false;
    this.hub = new SyncEngineEventHub(options.onProtocolError);

    const subs = createSyncEngineSubsystems(options, scheduler, this.hub, {
      getTrackedContext: () => ({
        workspaceAddr: this._workspaceAddr,
        workspaceIdtf: this._workspaceIdtf,
        existingIdByAddr: this.tracked.idByAddr,
        trackedElementsById: this.tracked.elementsById,
      }),
      onDeltaEmitted: (delta) => this.handleIncomingDeltaCommitted(delta),
      onWatchedStructureErased: (addrs) => this.handleWatchedStructureErased(addrs),
    });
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
      getWorkspaceAddr: () => this._workspaceAddr,
      getWorkspaceIdtf: () => this._workspaceIdtf,
      tracked: this.tracked,
      extraWatchedStructures: this.extraWatchedStructures,
      hub: this.hub,
      useSessionMarker: this.useSessionMarker,
      autoWatch: this.autoWatch,
      onResetWorkspace: () => {
        this.workspaceSeq++;
        this._workspaceAddr = null;
      },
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
    return this._workspaceIdtf;
  }
  get workspaceAddr(): ScAddr | null {
    return this._workspaceAddr;
  }
  get endpointUrl(): string | null {
    return this.transport.endpointUrl;
  }

  /** Updates the active workspace `sc_node_structure` system identifier (validates ASCII `ID_SYSTEM`). */
  setWorkspaceIdtf(workspaceIdtf: string): void {
    const trimmed = normalizeWorkspaceIdtf(workspaceIdtf);
    if (trimmed === this._workspaceIdtf) return;
    this.workspaceSeq++;
    this._workspaceIdtf = trimmed;
    this._workspaceAddr = trimmed.length > 0 ? (this.keynodes.getCached(trimmed) ?? null) : null;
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
      endpointUrl,
      previousUrl,
      transport: this.transport,
      keynodes: this.keynodes,
      tracked: this.tracked,
      hub: this.hub,
      useSessionMarker: this.useSessionMarker,
      autoWatch: this.autoWatch,
      isDisposed: () => this.disposed,
      nextEpoch: () => ++this.connectionEpoch,
      isActiveEpoch: (epoch) => epoch === this.connectionEpoch,
      refreshWorkspaceWatch: () => this.refreshWorkspaceWatch(),
      disconnectBeforeConnect: () => this.disconnect(),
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
    this.workspaceSeq++;
    this.sessionReady = false;
    this.connectInFlight = null;
    const staleEventIds = this.reconnect.reset();
    this.workspaceWatchPromise = null;
    await disconnectEngineSession({
      transport: this.transport,
      eventBridge: this.eventBridge,
      keynodes: this.keynodes,
      echoSuppressor: this.echoSuppressor,
      ledger: this.ledger,
      tracked: this.tracked,
      hub: this.hub,
      staleEventIds,
      destroyEvents: (ids) => this.client.destroyEvents(ids),
      clearWorkspaceState: () => {
        this._workspaceAddr = null;
        this.extraWatchedStructures.clear();
      },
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
  async pullStructure(structAddrOrIdtf: ScAddr | string, options?: OstisPullOptions): Promise<PullResult> {
    const workspaceIdtf = resolvePullStructureWorkspaceIdtf(
      structAddrOrIdtf,
      this._workspaceIdtf,
      this._workspaceAddr,
      options?.workspaceIdtf,
    );
    const shouldWatch = options?.watch ?? this.autoWatch;
    return this.runGuardedPull(
      options,
      (pullOpts) =>
        this.puller.pullStructure(structAddrOrIdtf, {
          ...pullOpts,
          ...(workspaceIdtf !== undefined ? { workspaceIdtf } : {}),
        }),
      (result) => {
        const action = classifyPulledStructureTarget({
          rootAddr: result.rootAddr,
          pulledWorkspaceIdtf: workspaceIdtf,
          activeWorkspaceIdtf: this._workspaceIdtf,
          activeWorkspaceAddr: this._workspaceAddr,
          shouldWatch,
        });
        if (action === 'update_workspace') {
          this.workspaceSeq++;
          this._workspaceAddr = result.rootAddr;
        } else if (action === 'watch_extra') {
          this.extraWatchedStructures.add(result.rootAddr);
          this.eventBridge.recordWatchedStructureArcs(result.rootAddr, result.rootMembershipArcByAddr);
        }
      },
    );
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
  async runAction(actionClassAddrOrIdtf: ScAddr | string, options?: ActionRunOptions): Promise<ActionRunResult> {
    await this.reconnect.awaitIfActive();
    return this.actionRunner.runAction(actionClassAddrOrIdtf, options);
  }

  /** Synchronizes the engine's tracked element map with a host projection and reconciles live watches. */
  async trackProjection(projection: SemanticDocumentProjection, options?: ScRpcCallOptions): Promise<void> {
    this.tracked.replaceWith(projection);
    if (this.autoWatch && this.transport.status === 'connected') await this.reconcileWatches(options);
  }

  /** Explicitly adds a structure `ScAddr` to live watching and reconciles server subscriptions. */
  async watchStructure(structAddr: ScAddr, options?: ScRpcCallOptions): Promise<void> {
    if (!isValidScAddr(structAddr, false)) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `watchStructure requires a positive ScAddr, got ${String(structAddr)}`,
      );
    }
    this.extraWatchedStructures.add(structAddr);
    if (this.transport.status === 'connected') await this.reconcileWatches(options);
  }

  /** Removes a structure `ScAddr` from explicit watching and destroys obsolete subscriptions. */
  async unwatchStructure(structAddr: ScAddr, options?: ScRpcCallOptions): Promise<void> {
    this.extraWatchedStructures.delete(structAddr);
    this.eventBridge.clearWatchedStructures([structAddr]);
    if (this.transport.status === 'connected') await this.reconcileWatches(options);
  }

  /** Reconciles `EventBridge` subscriptions against the current workspace and tracked elements. */
  async reconcileWatches(options?: ScRpcCallOptions): Promise<void> {
    if (this.transport.status !== 'connected') return;
    const desired = buildDesiredWatches({
      workspaceAddr: this._workspaceAddr,
      trackedElements: this.tracked.elementsById,
      ledger: this.ledger,
      extraStructureAddrs: this.extraWatchedStructures,
      watchElementConnectors: this.watchElementConnectors,
    });
    await this.eventBridge.reconcileSubscriptions(desired, options);
  }

  /** Awaits any active reconnect/workspace reconciliation, subscription ops, and in-flight hydration. */
  async whenReady(): Promise<void> {
    while (this.reconnect.currentPromise !== null || this.workspaceWatchPromise !== null) {
      if (this.reconnect.currentPromise !== null) await this.reconnect.currentPromise;
      if (this.workspaceWatchPromise !== null) await this.workspaceWatchPromise;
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

  private async runEchoGuardedPush(
    targetProjection: SemanticDocumentProjection,
    options: OstisPushOptions | undefined,
    explicitDeletedIds: readonly string[] | undefined,
    execute: (pushOpts: GraphPushOptions) => Promise<ScMemorySyncReport>,
  ): Promise<ScMemorySyncReport> {
    await this.reconnect.awaitIfActive();
    const epoch = this.connectionEpoch;
    const effectiveWorkspace =
      options?.workspaceIdtf !== undefined ? options.workspaceIdtf.trim() : this._workspaceIdtf;
    const report = await executeEchoGuardedPush({
      echoSuppressor: this.echoSuppressor,
      eventBridge: this.eventBridge,
      tracked: this.tracked,
      effectiveWorkspace,
      options,
      execute,
    });
    if (epoch !== this.connectionEpoch) return report;

    this.tracked.commitPushed(targetProjection, report, explicitDeletedIds);
    if (effectiveWorkspace === this._workspaceIdtf && effectiveWorkspace.length > 0) {
      const cachedWs = this.keynodes.getCached(effectiveWorkspace);
      if (cachedWs !== undefined && cachedWs > 0 && this._workspaceAddr !== cachedWs) {
        this.workspaceSeq++;
        this._workspaceAddr = cachedWs;
      }
    }
    if (this.autoWatch && this.transport.status === 'connected') await this.reconcileWatches(options);
    return report;
  }

  private runGuardedPull<T extends PullResult>(
    options: OstisPullOptions | undefined,
    execute: (pullOpts: OstisPullOptions) => Promise<T>,
    onResult?: (result: T) => void,
  ): Promise<T> {
    return executeGuardedPull({
      awaitReconnect: () => this.reconnect.awaitIfActive(),
      getEpoch: () => this.connectionEpoch,
      getStatus: () => this.transport.status,
      tracked: this.tracked,
      ledger: this.ledger,
      autoWatch: this.autoWatch,
      options,
      execute,
      onResult,
      reconcileWatches: (opts) => this.reconcileWatches(opts),
    });
  }

  private scheduleWorkspaceWatchRefresh(): void {
    const run = this.refreshWorkspaceWatch()
      .catch((err) => this.hub.emitWrappedError('refreshWorkspaceWatch', err))
      .finally(() => {
        if (this.workspaceWatchPromise === run) this.workspaceWatchPromise = null;
      });
    this.workspaceWatchPromise = run;
  }

  private async refreshWorkspaceWatch(): Promise<void> {
    const targetIdtf = this._workspaceIdtf;
    const epoch = this.connectionEpoch;
    const wsSeq = ++this.workspaceSeq;
    if (targetIdtf.length === 0 || this.transport.status !== 'connected') {
      this._workspaceAddr = null;
      await this.reconcileWatches();
      return;
    }
    const found = await this.keynodes.findKeynode(targetIdtf);
    if (epoch !== this.connectionEpoch || wsSeq !== this.workspaceSeq || this._workspaceIdtf !== targetIdtf) return;
    this._workspaceAddr = found !== null && found > 0 ? found : null;
    await this.reconcileWatches();
  }

  private handleWatchedStructureErased(erasedAddrs: readonly ScAddr[]): void {
    this.eventBridge.clearWatchedStructures(erasedAddrs);
    const res = pruneErasedWatchedStructures(erasedAddrs, this._workspaceAddr, this.extraWatchedStructures);
    if (res.workspaceErased) {
      if (this._workspaceIdtf.length > 0) this.keynodes.invalidate(this._workspaceIdtf);
      this.workspaceSeq++;
      this._workspaceAddr = null;
    }
    if (res.anyChanged) this.triggerBackgroundReconcile(true);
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
