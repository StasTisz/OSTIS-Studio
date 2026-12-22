/*
 * Session connect/disconnect, workspace identifier normalization, and echo/pull guards
 * extracted from `syncEngine.ts` / `syncEngineReconnect.ts` to keep every `src/ostis/` module <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type {
  ScAddr,
  ScConnectionStatus,
  ScMemoryDelta,
  ScMemorySyncReport,
  SemanticDocumentProjection,
  SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { EchoSuppressor } from './echoSuppressor.ts';
import type { EventBridge } from './eventBridge.ts';
import type { GraphPuller, PullResult } from './graphPuller.ts';
import type { GraphPushOptions, PushMutationCallback } from './graphPusher.ts';
import type { KeynodeCache } from './keynodeCache.ts';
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
  readonly takePendingOrphanEventIds?: () => number[];
  readonly restoreOrphanEventIds?: (ids: readonly number[]) => void;
  readonly destroyEvents?: (ids: readonly number[]) => Promise<boolean>;
}): Promise<boolean> {
  const switchedEndpoint = params.previousUrl !== null && params.previousUrl !== params.endpointUrl;
  const wasErrorSession = params.transport.status === 'error';
  const previousTrackedIds = switchedEndpoint || wasErrorSession ? params.tracked.elementIds() : [];
  const sameUrlOrphans = !switchedEndpoint ? (params.takePendingOrphanEventIds?.() ?? []) : [];

  if (params.transport.status !== 'disconnected') await params.disconnectBeforeConnect();
  if (params.isDisposed()) throw new ScServerError('TRANSPORT_CLOSED', 'OstisSyncEngine has been disposed');

  // C7 (Phase 2.3) & C6 (Phase 2.4): Emit sessionReset immediately once old bindings are cleared so a
  // failed switch or terminal `'error'` reconnect to a rebuilt server never leaves stale ScAddrs bound.
  if (previousTrackedIds.length > 0) {
    if (switchedEndpoint) {
      params.hub.emitSessionReset(
        'endpoint_changed',
        previousTrackedIds,
        `Switched sc-server endpoint to ${params.endpointUrl}`,
      );
    } else if (wasErrorSession) {
      params.hub.emitSessionReset(
        'server_restarted',
        previousTrackedIds,
        'Reconnected after terminal transport error; all bound ScAddrs were cleared',
      );
    }
  }

  const epoch = params.nextEpoch();
  const assertActive = () => {
    if (!params.isActiveEpoch(epoch)) {
      throw new ScServerError('TRANSPORT_CLOSED', 'Connection aborted by disconnect or reconnect');
    }
  };
  let orphansPending = sameUrlOrphans.length > 0;
  try {
    await params.transport.connect(params.endpointUrl);
    assertActive();

    // C1 (Phase 2.4): Best-effort destroy orphaned ScEvent IDs left over from a prior same-URL error drop
    // before establishing new subscriptions (idempotent on restarted servers).
    if (orphansPending && params.destroyEvents !== undefined) {
      try {
        const destroyed = await params.destroyEvents(sameUrlOrphans);
        if (destroyed) orphansPending = false;
      } catch (cleanupErr) {
        // Keep `orphansPending = true` so active retries/disconnects still flush them, while aborted switches drop them.
        void cleanupErr;
      }
      assertActive();
    }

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
    const stillActive = params.isActiveEpoch(epoch);
    if (stillActive && orphansPending) {
      params.restoreOrphanEventIds?.(sameUrlOrphans);
      orphansPending = false;
    }
    return stillActive;
  } catch (err) {
    const wasActive = params.isActiveEpoch(epoch);
    if (wasActive) {
      await params.disconnectBeforeConnect();
      if (orphansPending) params.restoreOrphanEventIds?.(sameUrlOrphans);
    }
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

/** Resolves the effective `workspaceIdtf` for `OstisSyncEngine.pullStructure` without hijacking unrelated numeric addrs (C6). */
export function resolvePullStructureWorkspaceIdtf(
  structAddrOrIdtf: ScAddr | string,
  activeWorkspaceIdtf: string,
  activeWorkspaceAddr: ScAddr | null,
  explicitWorkspaceIdtf: string | undefined,
): string | undefined {
  if (explicitWorkspaceIdtf !== undefined) return explicitWorkspaceIdtf.trim();
  if (typeof structAddrOrIdtf === 'string') return structAddrOrIdtf.trim();
  if (activeWorkspaceAddr !== null && structAddrOrIdtf === activeWorkspaceAddr) return activeWorkspaceIdtf;
  return undefined;
}

/** Collects `systemIdtf`s invalidated by an incoming remote `ScMemoryDelta` (deletions and renames, M9). */
export function collectInvalidatedSystemIdtfs(
  trackedElementsById: ReadonlyMap<string, SemanticElementProjection>,
  delta: ScMemoryDelta,
): string[] {
  const out: string[] = [];
  for (const delId of delta.deletedIds) {
    const prev = trackedElementsById.get(delId);
    if (prev !== undefined && prev.systemIdtf.length > 0) out.push(prev.systemIdtf);
  }
  for (const createdEl of delta.created) {
    if (createdEl.systemIdtf.length > 0) out.push(createdEl.systemIdtf);
  }
  for (const nextEl of delta.updated) {
    const prev = trackedElementsById.get(nextEl.id);
    if (prev !== undefined && prev.systemIdtf !== nextEl.systemIdtf) {
      if (prev.systemIdtf.length > 0) out.push(prev.systemIdtf);
      if (nextEl.systemIdtf.length > 0) out.push(nextEl.systemIdtf);
    }
  }
  return out;
}

/** Classifies whether a pulled structure belongs to the active workspace or an extra watched structure (C6). */
export function classifyPulledStructureTarget(params: {
  readonly rootAddr: ScAddr;
  readonly pulledWorkspaceIdtf: string | undefined;
  readonly activeWorkspaceIdtf: string;
  readonly activeWorkspaceAddr: ScAddr | null;
  readonly shouldWatch: boolean;
}): 'update_workspace' | 'watch_extra' | 'none' {
  if (params.rootAddr <= 0) return 'none';
  const matchesWorkspace =
    params.activeWorkspaceIdtf.length > 0 &&
    (params.pulledWorkspaceIdtf === params.activeWorkspaceIdtf ||
      (params.activeWorkspaceAddr !== null && params.rootAddr === params.activeWorkspaceAddr));
  if (matchesWorkspace) return params.activeWorkspaceAddr !== params.rootAddr ? 'update_workspace' : 'none';
  return params.shouldWatch ? 'watch_extra' : 'none';
}

/** Applies post-pull workspace/extra-structure classification side effects for `OstisSyncEngine.pullStructure`. */
export function applyPulledStructureClassification(params: {
  readonly rootAddr: ScAddr;
  readonly rootMembershipArcByAddr: ReadonlyMap<ScAddr, ScAddr> | undefined;
  readonly pulledWorkspaceIdtf: string | undefined;
  readonly activeWorkspaceIdtf: string;
  readonly activeWorkspaceAddr: ScAddr | null;
  readonly shouldWatch: boolean;
  readonly extraWatchedStructures: Set<ScAddr>;
  readonly eventBridge: EventBridge;
  readonly onUpdateWorkspaceAddr: (addr: ScAddr) => void;
}): void {
  const action = classifyPulledStructureTarget(params);
  if (action === 'update_workspace') {
    params.onUpdateWorkspaceAddr(params.rootAddr);
  } else if (action === 'watch_extra') {
    params.extraWatchedStructures.add(params.rootAddr);
    params.eventBridge.recordWatchedStructureArcs(params.rootAddr, params.rootMembershipArcByAddr);
  }
}

/** Resolves the workspace `ScAddr` read-only and reconciles watches if the workspace/epoch sequence is still active. */
export async function executeWorkspaceWatchRefresh(params: {
  readonly targetIdtf: string;
  readonly isConnected: () => boolean;
  readonly isStillCurrent: () => boolean;
  readonly findKeynode: (idtf: string) => Promise<ScAddr | null>;
  readonly setWorkspaceAddr: (addr: ScAddr | null) => void;
  readonly reconcileWatches: () => Promise<void>;
}): Promise<void> {
  if (params.targetIdtf.length === 0 || !params.isConnected()) {
    params.setWorkspaceAddr(null);
    await params.reconcileWatches();
    return;
  }
  const found = await params.findKeynode(params.targetIdtf);
  if (!params.isStillCurrent()) return;
  params.setWorkspaceAddr(found !== null && found > 0 ? found : null);
  await params.reconcileWatches();
}

/** Handles post-pull workspace resumption and extra-structure classification for `pullStructure`. */
export function handlePullStructureResult(params: {
  readonly rootAddr: ScAddr;
  readonly rootMembershipArcByAddr: ReadonlyMap<ScAddr, ScAddr> | undefined;
  readonly pulledWorkspaceIdtf: string | undefined;
  readonly activeWorkspaceIdtf: string;
  readonly activeWorkspaceAddr: ScAddr | null;
  readonly shouldWatch: boolean;
  readonly extraWatchedStructures: Set<ScAddr>;
  readonly eventBridge: EventBridge;
  readonly onResumeWorkspaceWatch: () => void;
  readonly onUpdateWorkspaceAddr: (addr: ScAddr) => void;
}): void {
  if (
    params.activeWorkspaceIdtf.length > 0 &&
    (params.pulledWorkspaceIdtf === params.activeWorkspaceIdtf ||
      (params.activeWorkspaceAddr !== null && params.rootAddr === params.activeWorkspaceAddr))
  ) {
    params.onResumeWorkspaceWatch();
  }
  applyPulledStructureClassification(params);
}

/** Runs a push with echo suppression, commits tracked bindings, updates workspace addr, and reconciles watches. */
export async function executeCommittedEchoPush(params: {
  readonly awaitReconnect: () => Promise<void>;
  readonly getEpoch: () => number;
  readonly getStatus: () => ScConnectionStatus;
  readonly echoSuppressor: EchoSuppressor;
  readonly eventBridge: EventBridge;
  readonly keynodes: KeynodeCache;
  readonly tracked: TrackedProjectionStore;
  readonly autoWatch: boolean;
  readonly activeWorkspaceIdtf: string;
  readonly activeWorkspaceAddr: ScAddr | null;
  readonly targetProjection: SemanticDocumentProjection;
  readonly options: OstisPushOptions | undefined;
  readonly explicitDeletedIds: readonly string[] | undefined;
  readonly execute: (pushOpts: GraphPushOptions) => Promise<ScMemorySyncReport>;
  readonly onResumeAndUpdateWorkspace: (addr: ScAddr | null) => void;
  readonly reconcileWatches: (options?: ScRpcCallOptions) => Promise<void>;
}): Promise<ScMemorySyncReport> {
  await params.awaitReconnect();
  const epoch = params.getEpoch();
  const effectiveWorkspace =
    params.options?.workspaceIdtf !== undefined ? params.options.workspaceIdtf.trim() : params.activeWorkspaceIdtf;
  const report = await executeEchoGuardedPush({
    echoSuppressor: params.echoSuppressor,
    eventBridge: params.eventBridge,
    tracked: params.tracked,
    effectiveWorkspace,
    options: params.options,
    execute: params.execute,
  });
  if (epoch !== params.getEpoch()) return report;

  params.tracked.commitPushed(params.targetProjection, report, params.explicitDeletedIds);
  if (effectiveWorkspace === params.activeWorkspaceIdtf && effectiveWorkspace.length > 0) {
    const cachedWs = params.keynodes.getCached(effectiveWorkspace);
    const nextWsAddr =
      cachedWs !== undefined && cachedWs > 0 && params.activeWorkspaceAddr !== cachedWs ? cachedWs : null;
    params.onResumeAndUpdateWorkspace(nextWsAddr);
  }
  if (params.autoWatch && params.getStatus() === 'connected') await params.reconcileWatches(params.options);
  return report;
}

/** Executes a guarded `pullStructure` with workspace resolution, watch resumption, and extra-structure tracking. */
export function executeGuardedPullStructure(params: {
  readonly structAddrOrIdtf: ScAddr | string;
  readonly activeWorkspaceIdtf: string;
  readonly activeWorkspaceAddr: ScAddr | null;
  readonly options: OstisPullOptions | undefined;
  readonly autoWatch: boolean;
  readonly puller: GraphPuller;
  readonly extraWatchedStructures: Set<ScAddr>;
  readonly eventBridge: EventBridge;
  readonly onResumeWorkspaceWatch: () => void;
  readonly onUpdateWorkspaceAddr: (addr: ScAddr) => void;
  readonly runGuardedPull: <T extends PullResult>(
    options: OstisPullOptions | undefined,
    execute: (pullOpts: OstisPullOptions) => Promise<T>,
    onResult?: (result: T) => void,
  ) => Promise<T>;
}): Promise<PullResult> {
  const workspaceIdtf = resolvePullStructureWorkspaceIdtf(
    params.structAddrOrIdtf,
    params.activeWorkspaceIdtf,
    params.activeWorkspaceAddr,
    params.options?.workspaceIdtf,
  );
  const shouldWatch = params.options?.watch ?? params.autoWatch;
  return params.runGuardedPull(
    params.options,
    (pullOpts) =>
      params.puller.pullStructure(params.structAddrOrIdtf, {
        ...pullOpts,
        ...(workspaceIdtf !== undefined ? { workspaceIdtf } : {}),
      }),
    (result) =>
      handlePullStructureResult({
        rootAddr: result.rootAddr,
        rootMembershipArcByAddr: result.rootMembershipArcByAddr,
        pulledWorkspaceIdtf: workspaceIdtf,
        activeWorkspaceIdtf: params.activeWorkspaceIdtf,
        activeWorkspaceAddr: params.activeWorkspaceAddr,
        shouldWatch,
        extraWatchedStructures: params.extraWatchedStructures,
        eventBridge: params.eventBridge,
        onResumeWorkspaceWatch: params.onResumeWorkspaceWatch,
        onUpdateWorkspaceAddr: params.onUpdateWorkspaceAddr,
      }),
  );
}
