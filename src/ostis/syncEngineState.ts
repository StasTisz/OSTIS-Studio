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

/** Removes erased extra watched structures and reports whether the active `workspaceAddr` was erased (C8, M10). */
export function pruneErasedWatchedStructures(
  erasedAddrs: readonly ScAddr[],
  activeWorkspaceAddr: ScAddr | null,
  extraWatchedStructures: Set<ScAddr>,
): { readonly workspaceErased: boolean; readonly anyChanged: boolean } {
  let workspaceErased = false;
  let anyChanged = false;
  for (const addr of erasedAddrs) {
    if (activeWorkspaceAddr !== null && addr === activeWorkspaceAddr) {
      workspaceErased = true;
      anyChanged = true;
    }
    if (extraWatchedStructures.delete(addr)) anyChanged = true;
  }
  return { workspaceErased, anyChanged };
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
