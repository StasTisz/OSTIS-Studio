/*
 * Read-only/resolve split keynode cache for `sc-server@0.10.2+`.
 * Keeps exact system identifiers (never camelCases), never mutates KB during `findKeynodes`,
 * caches only valid non-zero `ScAddr`s, and detects server restarts to clear stale addresses.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import {
  isValidScTypeBits,
  SC_TYPE_CONST,
  SC_TYPE_NODE,
  SC_TYPE_NODE_CLASS,
  SC_TYPE_NODE_NON_ROLE,
  SC_TYPE_NODE_ROLE,
  ScType,
} from '../core/scType.ts';
import { ScServerError, type KeynodeResolveSpec, type ScKeynodeRequest, type ScRpcCallOptions } from './types.ts';
import { unwrapScTypeBits } from './wireCodec.ts';

const CONST_NODE = SC_TYPE_CONST | SC_TYPE_NODE;
const CONST_NODE_CLASS = SC_TYPE_CONST | SC_TYPE_NODE_CLASS;
const CONST_NODE_ROLE = SC_TYPE_CONST | SC_TYPE_NODE_ROLE;
const CONST_NODE_NON_ROLE = SC_TYPE_CONST | SC_TYPE_NODE_NON_ROLE;

/**
 * Canonical `ScType` bitmasks for core OSTIS 0.10 system, action, and event keynodes
 * verified against `standards/keynodes.lock.json` (`ostisStandard` + all 37 `scMachineActionsAndEvents`).
 */
export const WELL_KNOWN_KEYNODE_TYPES: Readonly<Record<string, number>> = {
  // Core identifiers & languages (`ostisStandard`)
  lang_en: CONST_NODE_CLASS,
  lang_ru: CONST_NODE_CLASS,
  nrel_idtf: CONST_NODE_NON_ROLE,
  nrel_inclusion: CONST_NODE_NON_ROLE,
  nrel_main_idtf: CONST_NODE_NON_ROLE,
  nrel_system_identifier: CONST_NODE_NON_ROLE,

  // All 37 `scMachineActionsAndEvents` keynodes from `standards/keynodes.lock.json`
  abstract_sc_agent: CONST_NODE_CLASS,
  action: CONST_NODE_CLASS,
  action_deactivated: CONST_NODE_CLASS,
  action_finished: CONST_NODE_CLASS,
  action_finished_successfully: CONST_NODE_CLASS,
  action_finished_unsuccessfully: CONST_NODE_CLASS,
  action_finished_with_error: CONST_NODE_CLASS,
  action_initiated: CONST_NODE_CLASS,
  action_state: CONST_NODE_CLASS,
  behavioral_action: CONST_NODE_CLASS,
  effector_action: CONST_NODE_CLASS,
  information_action: CONST_NODE_CLASS,
  myself: CONST_NODE,
  nrel_basic_sequence: CONST_NODE_NON_ROLE,
  nrel_initiation_condition_and_result: CONST_NODE_NON_ROLE,
  nrel_primary_initiation_condition: CONST_NODE_NON_ROLE,
  nrel_result: CONST_NODE_NON_ROLE,
  nrel_sc_agent_action_class: CONST_NODE_NON_ROLE,
  nrel_sc_agent_program: CONST_NODE_NON_ROLE,
  receptor_action: CONST_NODE_CLASS,
  rrel_1: CONST_NODE_ROLE,
  rrel_2: CONST_NODE_ROLE,
  rrel_3: CONST_NODE_ROLE,
  rrel_last: CONST_NODE_ROLE,
  rrel_main_key_sc_element: CONST_NODE_ROLE,
  sc_event: CONST_NODE_CLASS,
  sc_event_after_generate_connector: CONST_NODE_NON_ROLE,
  sc_event_after_generate_edge: CONST_NODE_NON_ROLE,
  sc_event_after_generate_incoming_arc: CONST_NODE_NON_ROLE,
  sc_event_after_generate_outgoing_arc: CONST_NODE_NON_ROLE,
  sc_event_before_change_link_content: CONST_NODE_NON_ROLE,
  sc_event_before_erase_connector: CONST_NODE_NON_ROLE,
  sc_event_before_erase_edge: CONST_NODE_NON_ROLE,
  sc_event_before_erase_element: CONST_NODE_NON_ROLE,
  sc_event_before_erase_incoming_arc: CONST_NODE_NON_ROLE,
  sc_event_before_erase_outgoing_arc: CONST_NODE_NON_ROLE,
};

/** Default core system keynodes prefetched read-only after connecting to `sc-server`. */
export const CORE_SYSTEM_KEYNODE_IDTFS: readonly string[] = [
  'nrel_main_idtf',
  'nrel_system_identifier',
  'nrel_inclusion',
  'lang_ru',
  'lang_en',
  'action',
  'action_initiated',
  'action_finished',
  'action_finished_successfully',
  'action_finished_unsuccessfully',
  'action_finished_with_error',
  'nrel_result',
  'rrel_1',
  'rrel_2',
  'rrel_3',
];

const DEFAULT_IDENTITY_PROBES: readonly string[] = ['nrel_main_idtf', 'nrel_system_identifier', 'action'];
const DEFAULT_MAX_CACHE_SIZE = 512;

/** Narrow protocol surface required by `KeynodeCache`. */
export interface ScKeynodeQueryPort {
  queryKeynodes(requests: readonly ScKeynodeRequest[], options?: ScRpcCallOptions): Promise<ScAddr[]>;
}

/** Configuration options for `KeynodeCache`. */
export interface KeynodeCacheOptions {
  /** Maximum number of cached `system_idtf -> ScAddr` entries (default `512`). */
  readonly maxSize?: number;
}

/**
 * Session-scoped keynode address cache with strictly separated read-only `findKeynodes`
 * and explicit mutating `resolveKeynodes`, plus restart detection on reconnect.
 */
export class KeynodeCache {
  private readonly port: ScKeynodeQueryPort;
  private readonly maxSize: number;
  private readonly entries = new Map<string, ScAddr>();
  private epoch = 0;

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

  /** Removes a single keynode from cache. */
  invalidate(idtf: string): void {
    this.entries.delete(idtf);
  }

  /** Clears all cached keynode addresses (e.g. after `sc-server` restart or endpoint change). */
  clear(): void {
    this.epoch++;
    this.entries.clear();
  }

  /**
   * Read-only lookup for one or more system identifiers.
   * NEVER sends `command: "resolve"` and NEVER mutates the knowledge base.
   * Missing keynodes map to `0` and are NOT cached so future lookups observe newly created elements.
   */
  async findKeynodes(idtfs: readonly string[], options?: ScRpcCallOptions): Promise<ReadonlyMap<string, ScAddr>> {
    const result = new Map<string, ScAddr>();
    if (idtfs.length === 0) return result;

    const missing: string[] = [];
    const seenMissing = new Set<string>();

    for (const idtf of idtfs) {
      if (idtf.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', 'Keynode identifier must be non-empty', { action: 'keynodes' });
      }
      const cached = this.getCached(idtf);
      if (cached !== undefined) {
        result.set(idtf, cached);
      } else if (!seenMissing.has(idtf)) {
        seenMissing.add(idtf);
        missing.push(idtf);
      }
    }

    if (missing.length > 0) {
      const epoch = this.epoch;
      const requests: ScKeynodeRequest[] = missing.map((idtf) => ({ command: 'find', idtf }));
      const addrs = await this.port.queryKeynodes(requests, options);
      for (let i = 0; i < missing.length; i++) {
        const idtf = missing[i]!;
        const addr = addrs[i] ?? 0;
        if (addr > 0 && this.epoch === epoch) {
          this.setCached(idtf, addr);
        }
        result.set(idtf, addr);
      }
    }

    return result;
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
      if (spec.idtf.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', 'Keynode identifier must be non-empty', { action: 'keynodes' });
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
      const epoch = this.epoch;
      const requests: ScKeynodeRequest[] = toResolve.map((spec) => ({
        command: 'resolve',
        idtf: spec.idtf,
        elType: spec.elType,
      }));
      const addrs = await this.port.queryKeynodes(requests, options);
      for (let i = 0; i < toResolve.length; i++) {
        const idtf = toResolve[i]!.idtf;
        const addr = addrs[i] ?? 0;
        if (addr > 0 && this.epoch === epoch) {
          this.setCached(idtf, addr);
        }
        result.set(idtf, addr);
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
   * Probes previously cached anchor keynodes directly against `sc-server` after a reconnect.
   * Returns `true` when all probed addresses still match; clears cache and returns `false`
   * when any address changed (indicating `sc-machine` restarted with a fresh memory image).
   */
  async verifyServerIdentity(
    probeIdtfs: readonly string[] = DEFAULT_IDENTITY_PROBES,
    options?: ScRpcCallOptions,
  ): Promise<boolean> {
    const anchors: Array<{ readonly idtf: string; readonly expectedAddr: ScAddr }> = [];
    for (const idtf of probeIdtfs) {
      const expected = this.entries.get(idtf);
      if (expected !== undefined) {
        anchors.push({ idtf, expectedAddr: expected });
      }
    }
    if (anchors.length === 0) {
      for (const [idtf, expectedAddr] of this.entries) {
        anchors.push({ idtf, expectedAddr });
        if (anchors.length >= 3) break;
      }
    }
    if (anchors.length === 0) return true;

    const epoch = this.epoch;
    const requests: ScKeynodeRequest[] = anchors.map((a) => ({ command: 'find', idtf: a.idtf }));
    const liveAddrs = await this.port.queryKeynodes(requests, options);

    for (let i = 0; i < anchors.length; i++) {
      if (liveAddrs[i] !== anchors[i]!.expectedAddr) {
        if (this.epoch === epoch) {
          this.clear();
        }
        return false;
      }
    }
    return true;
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
