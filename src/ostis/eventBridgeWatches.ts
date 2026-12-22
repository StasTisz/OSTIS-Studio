/*
 * Pure subscription-planning helpers for `EventBridge` (`src/ostis/`):
 * builds deduplicated desired server `ScEvent` watches for the active workspace,
 * extra watched structures, tracked contours/links/nodes/pairs, and auxiliary identifier links.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, ScMemoryDelta, SemanticElementProjection } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { PullOptions, PullResult } from './graphPullHelpers.ts';
import { isLinkProjection } from './graphPushHelpers.ts';
import {
  isValidScEventId,
  SC_EVENT_TYPE,
  ScServerError,
  type OstisScheduler,
  type ScBatchItemOutcome,
  type ScEventCreateSpec,
  type ScEventType,
  type ScRpcCallOptions,
  type ScWireEventListener,
} from './types.ts';
import { isValidScAddr, MAX_TIMER_DELAY_MS } from './wireValidation.ts';

const EVENT_CREATE_CHUNK_SIZE = 64;

/** Narrow protocol surface consumed by `EventBridge` (implemented by `ScProtocolClient`). */
export interface ScEventBridgePort {
  subscribeEvent(listener: ScWireEventListener): () => void;
  createEventsBatch?(specs: readonly ScEventCreateSpec[], options?: ScRpcCallOptions): Promise<number[]>;
  createEventsSettled(
    specs: readonly ScEventCreateSpec[],
    options?: ScRpcCallOptions,
  ): Promise<ScBatchItemOutcome<number>[]>;
  destroyEvents(eventIds: readonly number[], options?: ScRpcCallOptions): Promise<boolean>;
  checkElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]>;
}

/** Snapshot of currently tracked canvas/workspace state queried during batch hydration. */
export interface EventBridgeTrackedContext {
  readonly workspaceAddr: ScAddr | null;
  readonly workspaceIdtf: string;
  readonly existingIdByAddr: ReadonlyMap<ScAddr, string>;
  readonly trackedElementsById: ReadonlyMap<string, SemanticElementProjection>;
  /** Active extra watched structure addrs; events for structures absent from this set are ignored (C8). */
  readonly watchedStructureAddrs?: ReadonlySet<ScAddr>;
  /** Monotonic isolation epoch bumped on local document switch / workspace pause to abort stale flushes (C8). */
  readonly isolationEpoch?: number;
}

/** Narrow hydration surface consumed by `EventBridge` (implemented by `GraphPuller`). */
export interface ScEventHydrationPort {
  hydrateAddrs(addrs: readonly ScAddr[], options?: PullOptions): Promise<PullResult>;
}

/** Configuration options for `EventBridge`. */
export interface EventBridgeOptions {
  /** Micro-batch trailing debounce delay in ms (default `120`; also smooths `BeforeChangeLinkContent`). */
  readonly batchDelayMs?: number;
  /** Maximum batch wait cap in ms preventing starvation under continuous event streams (default `600`). */
  readonly maxBatchWaitMs?: number;
  /** Maximum queued events before oldest-drop safety cap (default `4_096`). */
  readonly maxPendingEvents?: number;
  /** Injectable timer/clock scheduler (defaults to global timers). */
  readonly scheduler?: Pick<OstisScheduler, 'setTimeout' | 'clearTimeout' | 'now'>;
  /** Supplies current workspace & tracked element context for delta reconciliation. */
  readonly getTrackedContext?: () => EventBridgeTrackedContext;
  /** Internal hook called synchronously before external delta listeners when a non-empty delta is emitted. */
  readonly onDeltaEmitted?: (delta: ScMemoryDelta) => void;
  /** Internal hook invoked when a watched workspace or extra structure receives `BeforeEraseElement`. */
  readonly onWatchedStructureErased?: (erasedStructureAddrs: readonly ScAddr[]) => void;
  /** Non-fatal error sink for hydration or listener failures. */
  readonly onError?: (error: ScServerError) => void;
}

/** Clamps a numeric timer/cap option into `[min, MAX_TIMER_DELAY_MS]`, falling back on `NaN`/`Infinity`. */
export function clampBridgeInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(min, Math.floor(value)));
}

/** Empty default tracked context when `EventBridge` is used standalone without `OstisSyncEngine`. */
export function emptyTrackedContext(): EventBridgeTrackedContext {
  return {
    workspaceAddr: null,
    workspaceIdtf: '',
    existingIdByAddr: new Map(),
    trackedElementsById: new Map(),
  };
}

/** Semantic role describing why `EventBridge` subscribed to an `ScAddr`. */
export type WatchTargetRole = 'workspace' | 'watched_structure' | 'contour' | 'element' | 'link' | 'aux_link';

/** Desired single `(type, addr)` subscription entry produced by `buildDesiredWatches`. */
export interface DesiredWatchSpec {
  readonly key: string;
  readonly type: ScEventType;
  readonly addr: ScAddr;
  readonly role: WatchTargetRole;
  /** Canonical owner `ScAddr`s for `aux_link` (`nrel_main_idtf` / `nrel_system_identifier`) watches. */
  readonly ownerAddrs: ReadonlySet<ScAddr>;
}

/** Active subscription metadata tracked by `EventBridge`. */
export interface ActiveEventSubscription {
  readonly key: string;
  readonly eventId: number;
  readonly type: ScEventType;
  readonly addr: ScAddr;
  role: WatchTargetRole;
  ownerAddrs: Set<ScAddr>;
}

/** Canonical composite key deduplicating `(eventType, addr)` server subscriptions. */
export function watchSubscriptionKey(type: ScEventType, addr: ScAddr): string {
  return `${type}:${addr}`;
}

function rolePriority(role: WatchTargetRole): number {
  switch (role) {
    case 'workspace':
      return 6;
    case 'contour':
      return 5;
    case 'watched_structure':
      return 4;
    case 'link':
      return 3;
    case 'element':
      return 2;
    case 'aux_link':
      return 1;
  }
}

function upsertDesiredWatch(
  out: Map<string, { type: ScEventType; addr: ScAddr; role: WatchTargetRole; ownerAddrs: Set<ScAddr> }>,
  type: ScEventType,
  addr: ScAddr,
  role: WatchTargetRole,
  ownerAddr?: ScAddr,
): void {
  if (!isValidScAddr(addr, false)) return;
  const key = watchSubscriptionKey(type, addr);
  const existing = out.get(key);
  if (existing !== undefined) {
    if (rolePriority(role) > rolePriority(existing.role)) {
      existing.role = role;
    }
    if (ownerAddr !== undefined && isValidScAddr(ownerAddr, false)) {
      existing.ownerAddrs.add(ownerAddr);
    }
    return;
  }
  const ownerAddrs = new Set<ScAddr>();
  if (ownerAddr !== undefined && isValidScAddr(ownerAddr, false)) {
    ownerAddrs.add(ownerAddr);
  }
  out.set(key, { type, addr, role, ownerAddrs });
}

/**
 * Computes the deduplicated desired server subscription set for the active workspace,
 * tracked canonical elements (contours, links, nodes, pairs), and folded auxiliary links.
 */
export function buildDesiredWatches(options: {
  readonly workspaceAddr: ScAddr | null;
  readonly trackedElements: ReadonlyMap<string, SemanticElementProjection>;
  readonly ledger: AuxAddrLedger;
  readonly extraStructureAddrs?: ReadonlySet<ScAddr>;
  readonly watchElementConnectors?: boolean;
}): Map<string, DesiredWatchSpec> {
  const mutable = new Map<
    string,
    { type: ScEventType; addr: ScAddr; role: WatchTargetRole; ownerAddrs: Set<ScAddr> }
  >();
  const watchConnectors = options.watchElementConnectors === true;

  if (options.workspaceAddr !== null && isValidScAddr(options.workspaceAddr, false)) {
    upsertDesiredWatch(mutable, SC_EVENT_TYPE.AfterGenerateOutgoingArc, options.workspaceAddr, 'workspace');
    upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseOutgoingArc, options.workspaceAddr, 'workspace');
    upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, options.workspaceAddr, 'workspace');
  }

  if (options.extraStructureAddrs !== undefined) {
    for (const structAddr of options.extraStructureAddrs) {
      if (!isValidScAddr(structAddr, false)) continue;
      const role: WatchTargetRole = structAddr === options.workspaceAddr ? 'workspace' : 'watched_structure';
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.AfterGenerateOutgoingArc, structAddr, role);
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseOutgoingArc, structAddr, role);
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, structAddr, role);
    }
  }

  for (const el of options.trackedElements.values()) {
    const addr = el.scAddr;
    if (addr === undefined || !isValidScAddr(addr, false)) continue;

    const isConstStructureNode =
      el.kind === 'node' && ScType.from(el.scType).isStructure() && ScType.from(el.scType).isConst();

    if (el.kind === 'contour' || isConstStructureNode) {
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr, 'contour');
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseOutgoingArc, addr, 'contour');
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, addr, 'contour');
    } else if (isLinkProjection(el)) {
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeChangeLinkContent, addr, 'link');
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, addr, 'link');
      if (watchConnectors) {
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.AfterGenerateConnector, addr, 'link');
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseConnector, addr, 'link');
      }
    } else {
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, addr, 'element');
      if (watchConnectors) {
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.AfterGenerateConnector, addr, 'element');
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseConnector, addr, 'element');
      }
    }

    for (const rec of options.ledger.getMainIdtfRecordsForElement(el.id).values()) {
      if (isValidScAddr(rec.linkAddr, false)) {
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeChangeLinkContent, rec.linkAddr, 'aux_link', addr);
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, rec.linkAddr, 'aux_link', addr);
      }
    }
    for (const rec of options.ledger.getSharedMainIdtfRecordsForElement(el.id).values()) {
      if (isValidScAddr(rec.linkAddr, false)) {
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeChangeLinkContent, rec.linkAddr, 'aux_link', addr);
        upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, rec.linkAddr, 'aux_link', addr);
      }
    }
    const sysRec = options.ledger.getSystemIdtfRecord(el.id);
    if (sysRec !== undefined && isValidScAddr(sysRec.linkAddr, false)) {
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeChangeLinkContent, sysRec.linkAddr, 'aux_link', addr);
      upsertDesiredWatch(mutable, SC_EVENT_TYPE.BeforeEraseElement, sysRec.linkAddr, 'aux_link', addr);
    }
  }

  const result = new Map<string, DesiredWatchSpec>();
  for (const [key, entry] of mutable) {
    result.set(key, {
      key,
      type: entry.type,
      addr: entry.addr,
      role: entry.role,
      ownerAddrs: entry.ownerAddrs,
    });
  }
  return result;
}

/**
 * O2/M6: Pre-verifies target liveness in ONE `checkElements` RTT and creates server subscriptions
 * in optimistic 64-item `createEventsBatch` chunks (falling back to per-item `createEventsSettled`
 * on rare TOCTOU/RPC error) while respecting epoch/sequence abort and rollback guards.
 */
export async function createSubscriptionsChunked(params: {
  readonly client: ScEventBridgePort;
  readonly specs: readonly DesiredWatchSpec[];
  readonly isEpochValid: () => boolean;
  readonly isSuperseded: () => boolean;
  readonly register: (spec: DesiredWatchSpec, eventId: number) => void;
  readonly rollbackIds: (ids: readonly number[]) => Promise<void>;
  readonly options?: ScRpcCallOptions;
}): Promise<void> {
  const { client, specs, isEpochValid, isSuperseded, register, rollbackIds, options } = params;

  let liveSpecs = specs;
  if (client.createEventsBatch !== undefined && specs.length > 1) {
    const uniqueAddrs = [...new Set(specs.map((s) => s.addr))];
    try {
      const types = await client.checkElements(uniqueAddrs, options);
      if (!isEpochValid() || isSuperseded()) return;
      const alive = new Set<ScAddr>();
      for (let i = 0; i < uniqueAddrs.length; i++) {
        if ((types[i]?.value ?? 0) > 0) alive.add(uniqueAddrs[i]!);
      }
      liveSpecs = specs.filter((s) => alive.has(s.addr));
    } catch (err) {
      if (err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED') return;
      if (!isEpochValid() || isSuperseded()) return;
    }
  }

  for (let offset = 0; offset < liveSpecs.length; offset += EVENT_CREATE_CHUNK_SIZE) {
    if (!isEpochValid() || isSuperseded()) return;
    const chunk = liveSpecs.slice(offset, offset + EVENT_CREATE_CHUNK_SIZE);

    if (client.createEventsBatch !== undefined && chunk.length > 1) {
      try {
        const ids = await client.createEventsBatch(
          chunk.map((s) => ({ type: s.type, addr: s.addr })),
          options,
        );
        if (!isEpochValid()) {
          await rollbackIds(ids.filter((id) => isValidScEventId(id)));
          return;
        }
        for (let i = 0; i < chunk.length; i++) {
          const id = ids[i];
          if (id !== undefined && isValidScEventId(id)) register(chunk[i]!, id);
        }
        if (isSuperseded()) return;
        continue;
      } catch (err) {
        if (err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED') return;
        if (!isEpochValid() || isSuperseded()) return;
      }
    }

    for (const spec of chunk) {
      if (!isEpochValid() || isSuperseded()) return;
      const [outcome] = await client.createEventsSettled([{ type: spec.type, addr: spec.addr }], options);
      if (outcome === undefined || !outcome.ok || !isValidScEventId(outcome.value)) continue;
      if (!isEpochValid()) {
        await rollbackIds([outcome.value]);
        return;
      }
      register(spec, outcome.value);
    }
  }
}

/** Clones a retired subscription snapshot into a bounded FIFO map so in-flight/staged events still resolve its role. */
export function rememberRetiredSub(
  retiredByEventId: Map<number, ActiveEventSubscription>,
  sub: ActiveEventSubscription,
  maxEntries: number,
): void {
  if (retiredByEventId.size >= maxEntries) {
    const oldest = retiredByEventId.keys().next().value;
    if (oldest !== undefined) retiredByEventId.delete(oldest);
  }
  retiredByEventId.set(sub.eventId, {
    key: sub.key,
    eventId: sub.eventId,
    type: sub.type,
    addr: sub.addr,
    role: sub.role,
    ownerAddrs: new Set(sub.ownerAddrs),
  });
}

/**
 * Retires local subscription records bound to elements that received `BeforeEraseElement`:
 * `sc-machine` detaches subscriptions on erased elements, so recycled `ScAddr`s must be re-subscribed
 * while old `eventId`s are queued in `orphanedEventIds` for clean `events: delete` teardown.
 */
export function retireSubscriptionsForErasedAddrs(params: {
  readonly erasedAddrs: readonly ScAddr[];
  readonly activeByKey: Map<string, ActiveEventSubscription>;
  readonly activeByEventId: Map<number, ActiveEventSubscription>;
  readonly retiredByEventId: Map<number, ActiveEventSubscription>;
  readonly orphanedEventIds: Set<number>;
  readonly preserveRetired: boolean;
  readonly maxRetired: number;
}): void {
  const erasedSet = new Set<ScAddr>(params.erasedAddrs);
  for (const [key, active] of [...params.activeByKey]) {
    if (!erasedSet.has(active.addr)) continue;
    if (params.preserveRetired) rememberRetiredSub(params.retiredByEventId, active, params.maxRetired);
    params.activeByKey.delete(key);
    params.activeByEventId.delete(active.eventId);
    params.orphanedEventIds.add(active.eventId);
  }
}

/** Diffs `activeByKey` against `desiredSnapshot`, updating retained roles/owners and collecting obsolete keys. */
export function diffActiveWatches(
  activeByKey: ReadonlyMap<string, ActiveEventSubscription>,
  desiredSnapshot: ReadonlyMap<string, DesiredWatchSpec>,
): string[] {
  const toDeleteKeys: string[] = [];
  for (const [key, active] of activeByKey) {
    const nextSpec = desiredSnapshot.get(key);
    if (nextSpec === undefined) {
      toDeleteKeys.push(key);
    } else {
      active.role = nextSpec.role;
      active.ownerAddrs = new Set(nextSpec.ownerAddrs);
    }
  }
  return toDeleteKeys;
}

/** Collects `desired` specs that are not yet present in `activeByKey`. */
export function collectMissingWatchSpecs(
  desired: ReadonlyMap<string, DesiredWatchSpec>,
  activeByKey: ReadonlyMap<string, ActiveEventSubscription>,
): DesiredWatchSpec[] {
  const missing: DesiredWatchSpec[] = [];
  for (const [key, spec] of desired) {
    if (!activeByKey.has(key)) missing.push(spec);
  }
  return missing;
}

/** Tracks observed `extraWatchedStructure -> member` membership arcs (`memberAddr -> Map<structAddr, arcAddr>`). */
export type WatchedStructureArcMap = Map<ScAddr, Map<ScAddr, ScAddr>>;

/** Records a confirmed `ConstPermPosArc` attaching `memberAddr` to an extra watched structure `structAddr`. */
export function recordWatchedStructureArc(
  map: WatchedStructureArcMap,
  structAddr: ScAddr,
  memberAddr: ScAddr,
  arcAddr: ScAddr,
): void {
  if (!isValidScAddr(structAddr, false) || !isValidScAddr(memberAddr, false) || !isValidScAddr(arcAddr, false)) return;
  let structs = map.get(memberAddr);
  if (structs === undefined) {
    structs = new Map<ScAddr, ScAddr>();
    map.set(memberAddr, structs);
  }
  structs.set(structAddr, arcAddr);
}

/** Removes a recorded `(structAddr, memberAddr)` extra-structure membership arc. */
export function removeWatchedStructureArc(map: WatchedStructureArcMap, structAddr: ScAddr, memberAddr: ScAddr): void {
  const structs = map.get(memberAddr);
  if (structs === undefined) return;
  structs.delete(structAddr);
  if (structs.size === 0) map.delete(memberAddr);
}

/** Prunes all tracked membership arcs belonging to unwatched or erased extra structures. */
export function pruneWatchedStructureArcsByStructures(
  map: WatchedStructureArcMap,
  structAddrs: readonly ScAddr[],
): void {
  if (structAddrs.length === 0 || map.size === 0) return;
  const targets = new Set<ScAddr>(structAddrs);
  for (const [memberAddr, structs] of [...map]) {
    for (const sAddr of targets) structs.delete(sAddr);
    if (structs.size === 0) map.delete(memberAddr);
  }
}

/** Returns false for workspace/extra-structure events whose structure is currently paused or unwatched (C8). */
export function isActiveWatchedStructureOp(
  role: 'workspace' | 'watched_structure' | 'contour',
  structureAddr: ScAddr,
  ctx: EventBridgeTrackedContext,
): boolean {
  if (role === 'workspace') return ctx.workspaceAddr !== null && structureAddr === ctx.workspaceAddr;
  if (role === 'watched_structure') {
    return ctx.watchedStructureAddrs === undefined || ctx.watchedStructureAddrs.has(structureAddr);
  }
  return true;
}

/** Removes desired `workspace`/`watched_structure` entries for unwatched/paused structures (so `resubscribeAll` stays accurate). */
export function pruneDesiredWatchesByStructures(
  desired: Map<string, DesiredWatchSpec>,
  structAddrs: readonly ScAddr[],
): void {
  if (structAddrs.length === 0 || desired.size === 0) return;
  const targets = new Set<ScAddr>(structAddrs);
  for (const [key, spec] of [...desired]) {
    if ((spec.role === 'watched_structure' || spec.role === 'workspace') && targets.has(spec.addr)) {
      desired.delete(key);
    }
  }
}

/** Best-effort destroys `ids`, removing successes from `orphaned` and retaining failures for retry (M8). */
export async function destroyEventIdsWithOrphanTracking(
  client: Pick<ScEventBridgePort, 'destroyEvents'>,
  ids: readonly number[],
  orphaned: Set<number>,
  options?: ScRpcCallOptions,
  onError?: (err: unknown) => void,
): Promise<void> {
  if (ids.length === 0) return;
  try {
    await client.destroyEvents(ids, options);
    for (const id of ids) orphaned.delete(id);
  } catch (err) {
    for (const id of ids) orphaned.add(id);
    onError?.(err);
  }
}
