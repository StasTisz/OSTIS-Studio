/*
 * Reconnect reconciliation, workspace identifier normalization, and echo-guarded push
 * orchestration extracted from `syncEngine.ts` / `syncEngineState.ts` to keep every module <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type {
  ScAddr,
  ScConnectionStatus,
  ScMemoryDelta,
  ScMemorySyncReport,
  SemanticDocumentProjection,
} from '../core/ostisBoundary.ts';
import type { ScType } from '../core/scType.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { EchoSuppressor } from './echoSuppressor.ts';
import type { EventBridge } from './eventBridge.ts';
import type { GraphPushOptions, PushMutationCallback } from './graphPusher.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import type { ScProtocolClient } from './protocolClient.ts';
import type {
  OstisPullOptions,
  OstisPushOptions,
  SyncEngineEventHub,
  TrackedProjectionStore,
} from './syncEngineState.ts';
import { ScServerError, type ScRpcCallOptions } from './types.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';
import type { WsTransport } from './wsTransport.ts';

/** Executes the post-disconnect `connect()` sequence with epoch abort guards and rollback on failure. */
export async function connectEngineSession(params: {
  readonly endpointUrl: string;
  readonly previousUrl: string | null;
  readonly transport: WsTransport;
  readonly keynodes: KeynodeCache;
  readonly tracked: TrackedProjectionStore;
  readonly hub: SyncEngineEventHub;
  readonly useSessionMarker: boolean;
  readonly autoWatch: boolean;
  readonly isDisposed: () => boolean;
  readonly nextEpoch: () => number;
  readonly isActiveEpoch: (epoch: number) => boolean;
  readonly refreshWorkspaceWatch: () => Promise<void>;
  readonly disconnectBeforeConnect: () => Promise<void>;
}): Promise<boolean> {
  const switchedEndpoint = params.previousUrl !== null && params.previousUrl !== params.endpointUrl;
  const previousTrackedIds = switchedEndpoint ? params.tracked.elementIds() : [];
  if (params.transport.status !== 'disconnected') await params.disconnectBeforeConnect();
  if (params.isDisposed()) throw new ScServerError('TRANSPORT_CLOSED', 'OstisSyncEngine has been disposed');

  // C7: Emit `endpoint_changed` immediately once old endpoint bindings are cleared so a failed
  // switch (`url1 -> url2 fail -> url2 retry`) never leaves stale `url1` ScAddrs bound on the host.
  if (switchedEndpoint && previousTrackedIds.length > 0) {
    params.hub.emitSessionReset(
      'endpoint_changed',
      previousTrackedIds,
      `Switched sc-server endpoint to ${params.endpointUrl}`,
    );
  }

  const epoch = params.nextEpoch();
  const assertActive = () => {
    if (!params.isActiveEpoch(epoch)) {
      throw new ScServerError('TRANSPORT_CLOSED', 'Connection aborted by disconnect or reconnect');
    }
  };
  try {
    await params.transport.connect(params.endpointUrl);
    assertActive();

    await params.keynodes.prefetchCoreKeynodes();
    assertActive();

    if (params.useSessionMarker) {
      await params.keynodes.establishSessionMarker();
      assertActive();
    }

    if (params.autoWatch) {
      await params.refreshWorkspaceWatch();
      assertActive();
    }
    return params.isActiveEpoch(epoch);
  } catch (err) {
    if (params.isActiveEpoch(epoch)) await params.disconnectBeforeConnect();
    throw err;
  }
}

/** Destroys server subscriptions and releases the ephemeral session marker before tearing down local state. */
export async function disconnectEngineSession(params: {
  readonly transport: WsTransport;
  readonly eventBridge: EventBridge;
  readonly keynodes: KeynodeCache;
  readonly echoSuppressor: EchoSuppressor;
  readonly ledger: AuxAddrLedger;
  readonly tracked: TrackedProjectionStore;
  readonly hub: SyncEngineEventHub;
  readonly staleEventIds?: readonly number[];
  readonly destroyEvents?: (ids: readonly number[]) => Promise<boolean>;
  readonly clearWorkspaceState: () => void;
}): Promise<void> {
  try {
    if (params.transport.status === 'connected') {
      await params.eventBridge.destroyAll();
      if (params.staleEventIds !== undefined && params.staleEventIds.length > 0 && params.destroyEvents !== undefined) {
        try {
          await params.destroyEvents(params.staleEventIds);
        } catch (err) {
          params.hub.emitWrappedError('Best-effort stale destroyEvents on disconnect', err);
        }
      }
      try {
        await params.keynodes.releaseSessionMarker();
      } catch (err) {
        params.hub.emitWrappedError('Best-effort releaseSessionMarker on disconnect', err);
      }
    } else {
      params.eventBridge.resetLocalState();
    }
  } finally {
    params.echoSuppressor.reset();
    params.ledger.clear();
    params.keynodes.clear();
    params.clearWorkspaceState();
    params.tracked.clear();
    await params.transport.disconnect();
  }
}

/** Narrow reconnect-reconciliation collaborator context passed from `OstisSyncEngine`. */
export interface ReconnectReconcileContext {
  readonly isStale: () => boolean;
  readonly keynodes: KeynodeCache;
  readonly ledger: AuxAddrLedger;
  readonly echoSuppressor: EchoSuppressor;
  readonly eventBridge: EventBridge;
  readonly tracked: TrackedProjectionStore;
  readonly workspaceAddr: ScAddr | null;
  readonly workspaceIdtf: string;
  readonly extraWatchedStructures: readonly ScAddr[];
  readonly useSessionMarker: boolean;
  readonly autoWatch: boolean;
  readonly checkElements: (addrs: readonly ScAddr[]) => Promise<ScType[]>;
  readonly destroyEvents: (eventIds: readonly number[]) => Promise<boolean>;
  readonly takeStaleEventIds: () => number[];
  readonly restoreStaleEventIds: (ids: readonly number[]) => void;
  readonly onServerRestarted: (clearedIds: readonly string[]) => void;
  readonly onWorkspaceAddrDead: () => void;
  readonly onExtraStructuresDead: (deadAddrs: readonly ScAddr[]) => void;
  readonly onOfflineDelta: (delta: ScMemoryDelta) => void;
  readonly refreshWorkspaceWatch: () => Promise<void>;
  readonly reconcileWatches: () => Promise<void>;
}

/**
 * Verifies `sc-server` session identity after an automatic WebSocket reconnect:
 * - On server restart (`verifyServerIdentity() === false`): resets caches/ledger/watches,
 *   re-establishes the session marker, and signals `onServerRestarted` (host calls `unbindScAddrs`).
 * - On intact session: cleans up pre-drop server event IDs best-effort, prunes elements and extra
 *   watched structures deleted while offline, checks workspace liveness, and restores live watches.
 */
export async function runReconnectReconciliation(ctx: ReconnectReconcileContext): Promise<void> {
  const intact = await ctx.keynodes.verifyServerIdentity();
  if (ctx.isStale()) return;

  if (!intact) {
    const clearedIds = ctx.tracked.clear();
    ctx.ledger.clear();
    ctx.echoSuppressor.reset();
    ctx.eventBridge.resetLocalState();
    ctx.takeStaleEventIds();

    await ctx.keynodes.prefetchCoreKeynodes();
    if (ctx.isStale()) return;
    if (ctx.useSessionMarker) {
      await ctx.keynodes.establishSessionMarker();
      if (ctx.isStale()) return;
    }
    ctx.onServerRestarted(clearedIds);
    if (ctx.autoWatch) {
      await ctx.refreshWorkspaceWatch();
    }
    return;
  }

  const staleIds = ctx.takeStaleEventIds();
  if (staleIds.length > 0) {
    try {
      await ctx.destroyEvents(staleIds);
    } catch (cleanupErr) {
      // C5: Put un-destroyed IDs back so a subsequent reconnect or dispose destroys them cleanly.
      ctx.restoreStaleEventIds(staleIds);
      void cleanupErr;
    }
  }
  if (ctx.isStale()) return;

  const boundEntries = ctx.tracked.boundEntries();
  const checkAddrs = boundEntries.map((e) => e.addr);
  const wsCheckIdx = ctx.workspaceAddr !== null && ctx.workspaceAddr > 0 ? checkAddrs.length : -1;
  if (wsCheckIdx >= 0) checkAddrs.push(ctx.workspaceAddr!);
  const extraCheckStart = checkAddrs.length;
  for (const extraAddr of ctx.extraWatchedStructures) {
    if (extraAddr > 0) checkAddrs.push(extraAddr);
  }

  let needsWorkspaceRefresh = ctx.workspaceAddr === null && ctx.workspaceIdtf.length > 0;
  if (checkAddrs.length > 0) {
    const types = await ctx.checkElements(checkAddrs);
    if (ctx.isStale()) return;

    const deletedIds: string[] = [];
    const deadAddrs: ScAddr[] = [];
    for (let i = 0; i < boundEntries.length; i++) {
      const entry = boundEntries[i]!;
      if (types[i]!.value === 0) {
        deletedIds.push(entry.id);
        deadAddrs.push(entry.addr);
        ctx.tracked.deleteById(entry.id);
        ctx.ledger.markElementErased(entry.id, entry.addr);
        ctx.ledger.removeElement(entry.id);
      }
    }

    const wsType = wsCheckIdx >= 0 ? types[wsCheckIdx] : undefined;
    if (wsCheckIdx >= 0 && (wsType === undefined || !wsType.isStructure() || !wsType.isConst())) {
      if (ctx.workspaceIdtf.length > 0) ctx.keynodes.invalidate(ctx.workspaceIdtf);
      ctx.onWorkspaceAddrDead();
      needsWorkspaceRefresh = true;
    }

    // M10: Prune extra watched structures that vanished or were recycled into non-structures while offline.
    const deadExtra: ScAddr[] = [];
    for (let i = extraCheckStart; i < checkAddrs.length; i++) {
      const extraType = types[i];
      if (extraType === undefined || !extraType.isStructure() || !extraType.isConst()) {
        deadExtra.push(checkAddrs[i]!);
      }
    }
    if (deadExtra.length > 0) ctx.onExtraStructuresDead(deadExtra);

    if (deadAddrs.length > 0) ctx.ledger.markErased(deadAddrs);
    if (deletedIds.length > 0) {
      const updated = ctx.tracked.detachDeletedContours(new Set(deletedIds));
      ctx.onOfflineDelta({ created: [], updated, deletedIds });
    }
  }
  if (ctx.isStale()) return;

  if (ctx.autoWatch) {
    if (needsWorkspaceRefresh) await ctx.refreshWorkspaceWatch();
    else await ctx.reconcileWatches();
  } else {
    await ctx.eventBridge.resubscribeAll();
  }
}

/** Trims and validates an optional workspace `system_idtf` (empty string disables workspace attachment). */
export function normalizeWorkspaceIdtf(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && !isValidWireSystemIdtf(trimmed)) {
    throw new ScServerError(
      'VALIDATION_ERROR',
      `Invalid workspaceIdtf "${trimmed}": must be a valid ASCII system identifier`,
    );
  }
  return trimmed;
}

/** Builds the `GraphPusher` telemetry hook forwarding exact mutations into `EchoSuppressor`. */
export function createEchoMutationHook(echoSuppressor: EchoSuppressor): PushMutationCallback {
  return {
    onCreatedAddrs: (addrs) => echoSuppressor.registerCreatedAddrs(addrs),
    onCreatedConnectors: (connectors) => echoSuppressor.registerCreatedConnectors(connectors),
    onUpdatedLinkAddrs: (addrs) => echoSuppressor.registerUpdatedLinkAddrs(addrs),
    onDeletedAddrs: (addrs) => echoSuppressor.registerDeletedAddrs(addrs),
  };
}

/** Runs one outbound `GraphPusher` mutation inside an exact `EchoSuppressor` scope and drains staged external events. */
export async function executeEchoGuardedPush(params: {
  readonly echoSuppressor: EchoSuppressor;
  readonly eventBridge: EventBridge;
  readonly tracked: TrackedProjectionStore;
  readonly effectiveWorkspace: string;
  readonly options: OstisPushOptions | undefined;
  readonly execute: (pushOpts: GraphPushOptions) => Promise<ScMemorySyncReport>;
}): Promise<ScMemorySyncReport> {
  const pushOpts: GraphPushOptions = {
    ...params.options,
    workspaceIdtf: params.effectiveWorkspace,
    previousProjection: params.options?.previousProjection ?? params.tracked.buildProjectionSnapshot(),
    knownAddrsById: params.options?.knownAddrsById ?? params.tracked.buildKnownAddrsById(),
    mutationHook: createEchoMutationHook(params.echoSuppressor),
  };
  const token = params.echoSuppressor.beginMutation();
  try {
    return await params.execute(pushOpts);
  } finally {
    const released = params.echoSuppressor.endMutation(token);
    if (released.length > 0) params.eventBridge.enqueueReleasedEvents(released);
    else params.eventBridge.pruneRetiredSubscriptionsIfIdle();
  }
}

/** Executes one guarded `GraphPuller` read, merging tracked projection and reconciling watches when active. */
export async function executeGuardedPull<T extends { readonly projection: SemanticDocumentProjection }>(params: {
  readonly awaitReconnect: () => Promise<void>;
  readonly getEpoch: () => number;
  readonly getStatus: () => ScConnectionStatus;
  readonly tracked: TrackedProjectionStore;
  readonly ledger: AuxAddrLedger;
  readonly autoWatch: boolean;
  readonly options: OstisPullOptions | undefined;
  readonly execute: (pullOpts: OstisPullOptions) => Promise<T>;
  readonly onResult?: (result: T) => void;
  readonly reconcileWatches: (options?: ScRpcCallOptions) => Promise<void>;
}): Promise<T> {
  await params.awaitReconnect();
  const epoch = params.getEpoch();
  const result = await params.execute({
    ...params.options,
    existingIdByAddr: params.options?.existingIdByAddr ?? params.tracked.idByAddr,
    ledger: params.options?.ledger ?? params.ledger,
  });
  if (epoch !== params.getEpoch()) return result;
  params.onResult?.(result);
  params.tracked.mergeProjection(result.projection);
  if ((params.options?.watch ?? params.autoWatch) && params.getStatus() === 'connected') {
    await params.reconcileWatches(params.options);
  }
  return result;
}

/** Collaborator context owned by `OstisSyncEngine` for transport drop & reconnect orchestration. */
export interface ReconnectCoordinatorHost {
  readonly getConnectionEpoch: () => number;
  readonly getWorkspaceAddr: () => ScAddr | null;
  readonly getWorkspaceIdtf: () => string;
  readonly transport: WsTransport;
  readonly client: ScProtocolClient;
  readonly keynodes: KeynodeCache;
  readonly ledger: AuxAddrLedger;
  readonly echoSuppressor: EchoSuppressor;
  readonly eventBridge: EventBridge;
  readonly tracked: TrackedProjectionStore;
  readonly extraWatchedStructures: Set<ScAddr>;
  readonly hub: SyncEngineEventHub;
  readonly useSessionMarker: boolean;
  readonly autoWatch: boolean;
  readonly onResetWorkspace: () => void;
  readonly refreshWorkspaceWatch: () => Promise<void>;
  readonly reconcileWatches: () => Promise<void>;
}

/** Coordinates transport status transitions, pre-drop stale event IDs, and reconnect reconciliation. */
export class SyncReconnectCoordinator {
  private readonly host: ReconnectCoordinatorHost;
  private lastTransportStatus: ScConnectionStatus = 'disconnected';
  private readonly staleEventIdsFromDrop = new Set<number>();
  private reconnectSeq = 0;
  private activePromise: Promise<void> | null = null;

  constructor(host: ReconnectCoordinatorHost) {
    this.host = host;
  }

  get currentPromise(): Promise<void> | null {
    return this.activePromise;
  }

  reset(): number[] {
    this.reconnectSeq++;
    this.activePromise = null;
    const remaining = [...this.staleEventIdsFromDrop];
    this.staleEventIdsFromDrop.clear();
    return remaining;
  }

  takeStaleEventIds(): number[] {
    const ids = [...this.staleEventIdsFromDrop];
    this.staleEventIdsFromDrop.clear();
    return ids;
  }

  restoreStaleEventIds(ids: readonly number[]): void {
    for (const id of ids) this.staleEventIdsFromDrop.add(id);
  }

  async awaitIfActive(): Promise<void> {
    if (this.activePromise !== null) await this.activePromise;
  }

  handleTransportStatus(next: ScConnectionStatus): void {
    const prev = this.lastTransportStatus;
    this.lastTransportStatus = next;

    if (prev === 'connected' && (next === 'reconnecting' || next === 'error')) {
      this.reconnectSeq++;
      for (const id of this.host.eventBridge.onTransportLost()) {
        this.staleEventIdsFromDrop.add(id);
      }
      this.host.echoSuppressor.reset();
    } else if (prev === 'reconnecting' && next === 'connected') {
      const epoch = this.host.getConnectionEpoch();
      const seq = ++this.reconnectSeq;
      const run = this.run(epoch, seq).finally(() => {
        if (this.activePromise === run) this.activePromise = null;
      });
      this.activePromise = run;
    }
    this.host.hub.emitStatus(next);
  }

  private async run(epoch: number, seq: number): Promise<void> {
    const isStale = (): boolean => epoch !== this.host.getConnectionEpoch() || seq !== this.reconnectSeq;
    try {
      await runReconnectReconciliation({
        isStale,
        keynodes: this.host.keynodes,
        ledger: this.host.ledger,
        echoSuppressor: this.host.echoSuppressor,
        eventBridge: this.host.eventBridge,
        tracked: this.host.tracked,
        workspaceAddr: this.host.getWorkspaceAddr(),
        workspaceIdtf: this.host.getWorkspaceIdtf(),
        extraWatchedStructures: [...this.host.extraWatchedStructures],
        useSessionMarker: this.host.useSessionMarker,
        autoWatch: this.host.autoWatch,
        checkElements: (addrs) => this.host.client.checkElements(addrs),
        destroyEvents: (ids) => this.host.client.destroyEvents(ids),
        takeStaleEventIds: () => this.takeStaleEventIds(),
        restoreStaleEventIds: (ids) => this.restoreStaleEventIds(ids),
        onServerRestarted: (clearedIds) => {
          this.host.onResetWorkspace();
          this.host.extraWatchedStructures.clear();
          this.host.hub.emitSessionReset(
            'server_restarted',
            clearedIds,
            'sc-server restarted with a new session; all bound ScAddrs were cleared',
          );
        },
        onWorkspaceAddrDead: this.host.onResetWorkspace,
        onExtraStructuresDead: (deadAddrs) => {
          for (const addr of deadAddrs) this.host.extraWatchedStructures.delete(addr);
          this.host.eventBridge.clearWatchedStructures(deadAddrs);
        },
        onOfflineDelta: (delta) => this.host.hub.emitDelta(delta),
        refreshWorkspaceWatch: this.host.refreshWorkspaceWatch,
        reconcileWatches: this.host.reconcileWatches,
      });
    } catch (err) {
      if (isStale()) return;
      this.host.hub.emitWrappedError('Reconnect reconciliation', err);
      // M5: Best-effort destroy pre-drop stale event IDs and restore watches so transient RPC failures
      // never leak server subscriptions or leave live sync silently dead.
      if (this.host.transport.status === 'connected') {
        const remainingStale = this.takeStaleEventIds();
        if (remainingStale.length > 0) {
          try {
            await this.host.client.destroyEvents(remainingStale);
          } catch (cleanupErr) {
            this.restoreStaleEventIds(remainingStale);
            void cleanupErr;
          }
        }
        try {
          if (this.host.autoWatch) await this.host.reconcileWatches();
          else await this.host.eventBridge.resubscribeAll();
        } catch (fallbackErr) {
          if (!isStale()) this.host.hub.emitWrappedError('Reconnect fallback watch restore', fallbackErr);
        }
      }
    }
  }
}
