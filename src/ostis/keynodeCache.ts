/*
 * Read-only/resolve split keynode cache for `sc-server@0.10.2+`.
 * Keeps exact system identifiers (never camelCases), never mutates KB during `findKeynodes`,
 * caches only valid non-zero `ScAddr`s, and detects server restarts to clear stale addresses.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { isValidScTypeBits, ScType } from '../core/scType.ts';
import { CORE_SYSTEM_KEYNODE_IDTFS, WELL_KNOWN_KEYNODE_TYPES } from './keynodeConstants.ts';
import {
  ScServerError,
  type KeynodeResolveSpec,
  type ScConstructionItem,
  type ScKeynodeRequest,
  type ScLinkContentValue,
  type ScRpcCallOptions,
} from './types.ts';
import { unwrapScTypeBits } from './wireCodec.ts';
import { isValidScAddr, isValidWireSystemIdtf } from './wireValidation.ts';

export { CORE_SYSTEM_KEYNODE_IDTFS, WELL_KNOWN_KEYNODE_TYPES } from './keynodeConstants.ts';

const DEFAULT_IDENTITY_PROBES: readonly string[] = ['nrel_main_idtf', 'nrel_system_identifier', 'action'];
const DEFAULT_MAX_CACHE_SIZE = 512;
let nextSessionMarkerNonce = 0;

/** Narrow protocol surface required by `KeynodeCache`. */
export interface ScKeynodeQueryPort {
  queryKeynodes(requests: readonly ScKeynodeRequest[], options?: ScRpcCallOptions): Promise<ScAddr[]>;
  createElements?(items: readonly ScConstructionItem[], options?: ScRpcCallOptions): Promise<ScAddr[]>;
  checkElements?(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]>;
  getLinkContents?(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScLinkContentValue[]>;
  deleteElements?(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<boolean>;
}

/** Configuration options for `KeynodeCache`. */
export interface KeynodeCacheOptions {
  /** Maximum number of cached `system_idtf -> ScAddr` entries (default `512`). */
  readonly maxSize?: number;
}

interface DeferredFind {
  readonly idtf: string;
  readonly promise: Promise<ScAddr>;
  readonly resolve: (addr: ScAddr) => void;
  readonly reject: (err: unknown) => void;
}

/**
 * Session-scoped keynode address cache with strictly separated read-only `findKeynodes`
 * and explicit mutating `resolveKeynodes`, plus restart detection on reconnect.
 */
export class KeynodeCache {
  private readonly port: ScKeynodeQueryPort;
  private readonly maxSize: number;
  private readonly entries = new Map<string, ScAddr>();
  private readonly inFlightFinds = new Map<string, Promise<ScAddr>>();
  private readonly invalidatedAt = new Map<string, number>();
  private epoch = 0;
  private activeQueries = 0;
  private invalidationSeq = 0;
  private sessionMarker: { readonly addr: ScAddr; readonly nonce: string | null } | null = null;

  constructor(port: ScKeynodeQueryPort, options?: KeynodeCacheOptions) {
    this.port = port;
    const rawMax = options?.maxSize;
    this.maxSize =
      rawMax !== undefined && Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : DEFAULT_MAX_CACHE_SIZE;
  }

  /** Number of currently cached valid (`> 0`) keynode addresses. */
  get size(): number {
    return this.entries.size;
  }

  /** Synchronous cache lookup returning the cached `ScAddr` (promoting recency on hit), or `undefined` on miss. */
  getCached(idtf: string): ScAddr | undefined {
    const addr = this.entries.get(idtf);
    if (addr !== undefined) {
      this.entries.delete(idtf);
      this.entries.set(idtf, addr);
    }
    return addr;
  }

  /** Removes a single keynode from cache and prevents in-flight lookups from repopulating it with stale data. */
  invalidate(idtf: string): void {
    this.entries.delete(idtf);
    this.inFlightFinds.delete(idtf);
    if (this.activeQueries > 0) {
      this.invalidatedAt.set(idtf, ++this.invalidationSeq);
    }
  }

  /** Clears all cached keynode addresses (e.g. after `sc-server` restart or endpoint change). */
  clear(): void {
    this.epoch++;
    this.entries.clear();
    this.inFlightFinds.clear();
    this.invalidatedAt.clear();
    this.sessionMarker = null;
  }

  /**
   * Creates one ephemeral session identity marker in `sc-memory` RAM (a `ConstNodeLink` with a unique
   * per-session nonce when `port.getLinkContents` is available, or an anonymous `ConstNode` otherwise).
   * Because built-in KB keynodes retain identical addresses across `docker restart` and freed slots
   * can be reused deterministically after restart, verifying both type and nonce detects restarts reliably.
   */
  async establishSessionMarker(options?: ScRpcCallOptions): Promise<ScAddr> {
    if (this.port.createElements === undefined || this.port.checkElements === undefined) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        'KeynodeCache.establishSessionMarker requires port.createElements and port.checkElements',
      );
    }
    const startEpoch = this.epoch;
    const useNonceLink = this.port.getLinkContents !== undefined;
    const nonce = useNonceLink
      ? `ostis-session-marker:${Date.now().toString(36)}-${++nextSessionMarkerNonce}-${Math.random().toString(36).slice(2)}`
      : null;
    const item: ScConstructionItem =
      nonce !== null
        ? { el: 'link', type: ScType.ConstNodeLink, content: nonce, contentType: 'string' }
        : { el: 'node', type: ScType.ConstNode };
    const [addr] = await this.port.createElements([item], options);
    if (!isValidScAddr(addr, false)) {
      throw new ScServerError('PROTOCOL_ERROR', 'Failed to allocate ephemeral session marker element');
    }
    if (this.epoch !== startEpoch) {
      await this.tryDeleteMarker(addr, options);
      return addr;
    }
    const previous = this.sessionMarker;
    this.sessionMarker = { addr, nonce };
    if (previous !== null && previous.addr !== addr) {
      await this.tryDeleteMarker(previous.addr, options);
    }
    return addr;
  }

  /** Releases the ephemeral session marker element (if established) before a clean disconnect. */
  async releaseSessionMarker(options?: ScRpcCallOptions): Promise<void> {
    const marker = this.sessionMarker;
    this.sessionMarker = null;
    if (marker !== null && this.port.deleteElements !== undefined) {
      await this.port.deleteElements([marker.addr], options);
    }
  }

  /**
   * Read-only lookup for one or more system identifiers.
   * NEVER sends `command: "resolve"` and NEVER mutates the knowledge base.
   * Coalesces concurrent misses (eliminating thundering herd) and maps non-empty invalid
   * identifiers to `0` locally without failing valid identifiers in the same batch.
   */
  async findKeynodes(idtfs: readonly string[], options?: ScRpcCallOptions): Promise<ReadonlyMap<string, ScAddr>> {
    const result = new Map<string, ScAddr>();
    if (idtfs.length === 0) return result;

    // Pre-validate before mutating LRU recency or registering `inFlightFinds` promises.
    for (const idtf of idtfs) {
      if (idtf.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', 'Keynode identifier must be non-empty', { action: 'keynodes' });
      }
    }

    const toFetch: DeferredFind[] = [];
    const awaitedInFlight = new Map<string, Promise<ScAddr>>();
    const seenMissing = new Set<string>();

    for (const idtf of idtfs) {
      if (!isValidWireSystemIdtf(idtf)) {
        result.set(idtf, 0);
        continue;
      }
      const cached = this.getCached(idtf);
      if (cached !== undefined) {
        result.set(idtf, cached);
        continue;
      }
      if (seenMissing.has(idtf)) continue;
      seenMissing.add(idtf);

      const inFlight = this.inFlightFinds.get(idtf);
      if (inFlight !== undefined) {
        awaitedInFlight.set(idtf, inFlight);
        continue;
      }

      let resolveDeferred!: (addr: ScAddr) => void;
      let rejectDeferred!: (err: unknown) => void;
      const promise = new Promise<ScAddr>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
      });
      promise.catch(() => undefined);
      this.inFlightFinds.set(idtf, promise);
      toFetch.push({ idtf, promise, resolve: resolveDeferred, reject: rejectDeferred });
    }

    const fetchPromise = toFetch.length > 0 ? this.executeFindBatch(toFetch, result, options) : Promise.resolve();

    const waitEntries = [...awaitedInFlight.entries()];
    const waitPromises = waitEntries.map(async ([idtf, p]) => {
      result.set(idtf, await p);
    });

    await Promise.all([fetchPromise, ...waitPromises]);
    return result;
  }

  private async executeFindBatch(
    toFetch: readonly DeferredFind[],
    result: Map<string, ScAddr>,
    options?: ScRpcCallOptions,
  ): Promise<void> {
    const startEpoch = this.epoch;
    const startInvSeq = this.invalidationSeq;
    this.activeQueries++;
    try {
      const requests: ScKeynodeRequest[] = toFetch.map((entry) => ({ command: 'find', idtf: entry.idtf }));
      const addrs = await this.port.queryKeynodes(requests, options);
      for (let i = 0; i < toFetch.length; i++) {
        const entry = toFetch[i]!;
        const addr = addrs[i] ?? 0;
        if (this.inFlightFinds.get(entry.idtf) === entry.promise) {
          this.inFlightFinds.delete(entry.idtf);
        }
        if (addr > 0 && this.canCommitCachedEntry(entry.idtf, startEpoch, startInvSeq)) {
          this.setCached(entry.idtf, addr);
        }
        result.set(entry.idtf, addr);
        entry.resolve(addr);
      }
    } catch (err) {
      for (const entry of toFetch) {
        if (this.inFlightFinds.get(entry.idtf) === entry.promise) {
          this.inFlightFinds.delete(entry.idtf);
        }
        entry.reject(err);
      }
      throw err;
    } finally {
      this.finishActiveQuery();
    }
  }

  /** Convenience read-only lookup for a single keynode (`null` when absent). */
  async findKeynode(idtf: string, options?: ScRpcCallOptions): Promise<ScAddr | null> {
    const found = await this.findKeynodes([idtf], options);
    const addr = found.get(idtf) ?? 0;
    return addr > 0 ? addr : null;
  }

  /**
   * Explicitly resolves (finds or creates) keynodes using `command: "resolve"`.
   * Already-cached identifiers are returned without hitting the network.
   */
  async resolveKeynodes(
    specs: readonly KeynodeResolveSpec[],
    options?: ScRpcCallOptions,
  ): Promise<ReadonlyMap<string, ScAddr>> {
    const result = new Map<string, ScAddr>();
    if (specs.length === 0) return result;

    const toResolve: KeynodeResolveSpec[] = [];
    const seenTypes = new Map<string, number>();

    for (const spec of specs) {
      if (!isValidWireSystemIdtf(spec.idtf)) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `Keynode identifier must be a valid non-empty ASCII system identifier, got ${JSON.stringify(spec.idtf)}`,
          { action: 'keynodes' },
        );
      }
      const bits = unwrapScTypeBits(spec.elType);
      if (!isValidScTypeBits(bits) || !new ScType(bits).isNode()) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `resolveKeynodes("${spec.idtf}") requires a valid sc-node ScType, got 0x${bits.toString(16)}`,
          { action: 'keynodes' },
        );
      }
      const prevBits = seenTypes.get(spec.idtf);
      if (prevBits !== undefined) {
        if (prevBits !== bits) {
          throw new ScServerError(
            'VALIDATION_ERROR',
            `Conflicting ScType for duplicate keynode "${spec.idtf}" (0x${prevBits.toString(16)} vs 0x${bits.toString(16)})`,
            { action: 'keynodes' },
          );
        }
        continue;
      }
      seenTypes.set(spec.idtf, bits);

      const cached = this.getCached(spec.idtf);
      if (cached !== undefined) {
        result.set(spec.idtf, cached);
      } else {
        toResolve.push(spec);
      }
    }

    if (toResolve.length > 0) {
      const startEpoch = this.epoch;
      const startInvSeq = this.invalidationSeq;
      this.activeQueries++;
      try {
        const requests: ScKeynodeRequest[] = toResolve.map((spec) => ({
          command: 'resolve',
          idtf: spec.idtf,
          elType: spec.elType,
        }));
        const addrs = await this.port.queryKeynodes(requests, options);
        for (let i = 0; i < toResolve.length; i++) {
          const idtf = toResolve[i]!.idtf;
          const addr = addrs[i] ?? 0;
          if (addr > 0) {
            this.inFlightFinds.delete(idtf);
          }
          if (addr > 0 && this.canCommitCachedEntry(idtf, startEpoch, startInvSeq)) {
            this.setCached(idtf, addr);
          }
          result.set(idtf, addr);
        }
      } finally {
        this.finishActiveQuery();
      }
    }

    return result;
  }

  /**
   * Resolves a single keynode; falls back to `WELL_KNOWN_KEYNODE_TYPES[idtf]` when `elType` is omitted.
   * Throws `VALIDATION_ERROR` if `elType` is omitted for an unknown identifier (never guesses `ConstNode`).
   */
  async resolveKeynode(idtf: string, elType?: number | ScType, options?: ScRpcCallOptions): Promise<ScAddr> {
    const wellKnownType = Object.hasOwn(WELL_KNOWN_KEYNODE_TYPES, idtf) ? WELL_KNOWN_KEYNODE_TYPES[idtf] : undefined;
    const effectiveType = elType ?? wellKnownType;
    if (effectiveType === undefined) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `Cannot resolve unknown keynode "${idtf}" without an explicit ScType`,
        { action: 'keynodes' },
      );
    }
    const resolved = await this.resolveKeynodes([{ idtf, elType: effectiveType }], options);
    return resolved.get(idtf) ?? 0;
  }

  /** Prefetches core system keynodes in a single read-only batch (`find`). */
  async prefetchCoreKeynodes(options?: ScRpcCallOptions): Promise<ReadonlyMap<string, ScAddr>> {
    return this.findKeynodes(CORE_SYSTEM_KEYNODE_IDTFS, options);
  }

  /**
   * Probes the ephemeral session marker (if established) and cached anchor keynodes against `sc-server`.
   * Returns `true` when the server session is intact; clears cache and returns `false` when the
   * marker vanished or any anchor address changed (indicating `sc-machine` restarted).
   * Never treats arbitrary non-anchor user keys in the cache as restart anchors.
   */
  async verifyServerIdentity(
    probeIdtfs: readonly string[] = DEFAULT_IDENTITY_PROBES,
    options?: ScRpcCallOptions,
  ): Promise<boolean> {
    const startEpoch = this.epoch;
    const marker = this.sessionMarker;
    if (marker !== null && this.port.checkElements !== undefined) {
      const intact = await this.isSessionMarkerIntact(marker, options);
      if (!intact) {
        if (this.epoch === startEpoch && this.sessionMarker === marker) {
          this.clear();
          return false;
        }
        if (this.epoch !== startEpoch) {
          return false;
        }
      }
    }

    const anchors: Array<{ readonly idtf: string; readonly expectedAddr: ScAddr }> = [];
    const seen = new Set<string>();
    for (const idtf of probeIdtfs) {
      if (seen.has(idtf)) continue;
      seen.add(idtf);
      const expected = this.entries.get(idtf);
      if (expected !== undefined) {
        anchors.push({ idtf, expectedAddr: expected });
      }
    }
    if (anchors.length === 0) return true;

    const requests: ScKeynodeRequest[] = anchors.map((a) => ({ command: 'find', idtf: a.idtf }));
    const liveAddrs = await this.port.queryKeynodes(requests, options);

    for (let i = 0; i < anchors.length; i++) {
      if (liveAddrs[i] !== anchors[i]!.expectedAddr) {
        if (this.epoch === startEpoch) {
          this.clear();
        }
        return false;
      }
    }
    return true;
  }

  private async isSessionMarkerIntact(
    marker: { readonly addr: ScAddr; readonly nonce: string | null },
    options?: ScRpcCallOptions,
  ): Promise<boolean> {
    if (this.port.checkElements === undefined) return true;
    const [markerType] = await this.port.checkElements([marker.addr], options);
    const expectedBits = marker.nonce !== null ? ScType.ConstNodeLink.value : ScType.ConstNode.value;
    if (markerType === undefined || markerType.value !== expectedBits) {
      return false;
    }
    if (marker.nonce !== null && this.port.getLinkContents !== undefined) {
      try {
        const [content] = await this.port.getLinkContents([marker.addr], options);
        return content !== undefined && content.type === 'string' && content.value === marker.nonce;
      } catch (err) {
        if (err instanceof ScServerError && err.code === 'RPC_ERROR') {
          return false;
        }
        throw err;
      }
    }
    return true;
  }

  private async tryDeleteMarker(addr: ScAddr, options?: ScRpcCallOptions): Promise<void> {
    if (this.port.deleteElements === undefined) return;
    try {
      await this.port.deleteElements([addr], options);
    } catch (err) {
      void err;
    }
  }

  private canCommitCachedEntry(idtf: string, startEpoch: number, startInvSeq: number): boolean {
    if (this.epoch !== startEpoch) return false;
    return (this.invalidatedAt.get(idtf) ?? 0) <= startInvSeq;
  }

  private finishActiveQuery(): void {
    this.activeQueries--;
    if (this.activeQueries === 0) {
      this.invalidatedAt.clear();
    }
  }

  private setCached(idtf: string, addr: ScAddr): void {
    if (this.entries.has(idtf)) {
      this.entries.delete(idtf);
    } else if (this.entries.size >= this.maxSize) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(idtf, addr);
  }
}
