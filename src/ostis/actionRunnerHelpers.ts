/*
 * Stateless validation, construction, completion-status, and action-class discovery helpers
 * extracted from `actionRunner.ts` to keep every `src/ostis/` module <= 500 LOC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, ScConnectionStatus } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type {
  ActionClassInfo,
  ActionRunner,
  ActionRunOptions,
  ActionRunResult,
  ListActionClassesOptions,
  ScActionRunnerPort,
} from './actionRunner.ts';
import type { AuxAddrLedger } from './auxAddrLedger.ts';
import type { RawPulledElement } from './graphPullHelpers.ts';
import {
  clampFiniteInt,
  getAliasAddr,
  hydrateRawPulledGraph,
  loadPullServiceKeynodes,
  makeRawElement,
  triplesTemplate,
} from './graphPullHydration.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import type { TrackedProjectionStore } from './syncEngineState.ts';
import { ScServerError, type ScConstructionItem, type ScRpcCallOptions } from './types.ts';
import { isValidScAddr, isValidWireSystemIdtf, MAX_TIMER_DELAY_MS } from './wireValidation.ts';

const DEFAULT_MAX_ACTION_CLASSES = 64;
const MAX_ACTION_CLASSES_LIMIT = 512;
const MAX_ACTION_CLASS_BFS_DEPTH = 4;
const MAX_ACTION_CLASS_CANDIDATES = 1024;
const DEFAULT_ACTION_LANGUAGES: readonly string[] = ['lang_ru', 'lang_en'];

/** Validated target descriptor for an action class or argument (`ScAddr` or ASCII `system_idtf`). */
export type ValidatedActionTarget =
  { readonly kind: 'addr'; readonly addr: ScAddr } | { readonly kind: 'idtf'; readonly idtf: string };

/** Validates an action class or argument spec before any `sc-memory` RPC. */
export function validateActionTargetSpec(target: ScAddr | string, label: string): ValidatedActionTarget {
  if (typeof target === 'number') {
    if (!isValidScAddr(target, false)) {
      throw new ScServerError('VALIDATION_ERROR', `${label} must be a positive uint32 ScAddr, got ${String(target)}`);
    }
    return { kind: 'addr', addr: target };
  }
  const trimmed = target.trim();
  if (!isValidWireSystemIdtf(trimmed)) {
    throw new ScServerError(
      'VALIDATION_ERROR',
      `${label} must be a valid ASCII system identifier, got ${JSON.stringify(target)}`,
    );
  }
  return { kind: 'idtf', idtf: trimmed };
}

/** Validates and clamps an action completion timeout in ms (`1 .. MAX_TIMER_DELAY_MS`). */
export function normalizeActionTimeoutMs(raw: number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new ScServerError(
      'VALIDATION_ERROR',
      `Action timeoutMs must be a positive finite number, got ${String(raw)}`,
    );
  }
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.floor(raw)));
}

/** Builds the `create_elements` construction for an uninitiated `actionNode`, its class, and `rrel_1..N` args. */
export function buildActionConstruction(
  actionRootAddr: ScAddr,
  actionClassAddr: ScAddr,
  resolvedArgAddrs: readonly ScAddr[],
  rrelAddrs: readonly ScAddr[],
): ScConstructionItem[] {
  const construction: ScConstructionItem[] = [
    { el: 'node', type: ScType.ConstNode },
    {
      el: 'edge',
      type: ScType.ConstPermPosArc,
      src: { type: 'addr', value: actionRootAddr },
      trg: { type: 'ref', value: 0 },
    },
  ];
  if (actionClassAddr !== actionRootAddr) {
    construction.push({
      el: 'edge',
      type: ScType.ConstPermPosArc,
      src: { type: 'addr', value: actionClassAddr },
      trg: { type: 'ref', value: 0 },
    });
  }
  for (let i = 0; i < resolvedArgAddrs.length; i++) {
    const argArcRef = construction.length;
    construction.push({
      el: 'edge',
      type: ScType.ConstPermPosArc,
      src: { type: 'ref', value: 0 },
      trg: { type: 'addr', value: resolvedArgAddrs[i]! },
    });
    construction.push({
      el: 'edge',
      type: ScType.ConstPermPosArc,
      src: { type: 'addr', value: rrelAddrs[i]! },
      trg: { type: 'ref', value: argArcRef },
    });
  }
  return construction;
}

/** Checks whether `sourceAddr -> targetAddr` (`ConstPermPosArc`) exists in `sc-memory`. */
export async function hasIncomingActionMembership(
  client: ScActionRunnerPort,
  sourceAddr: ScAddr,
  targetAddr: ScAddr,
  options?: ScRpcCallOptions,
): Promise<boolean> {
  if (sourceAddr <= 0) return false;
  const matches = await client.searchByTemplate(
    triplesTemplate([
      [
        { type: 'addr', value: sourceAddr },
        { type: 'type', value: ScType.VarPermPosArc },
        { type: 'addr', value: targetAddr },
      ],
    ]),
    undefined,
    options,
  );
  return matches.length > 0;
}

/** Reads the `nrel_result` target address attached to `actionAddr`, if any. */
export async function readActionResultAddr(
  client: ScActionRunnerPort,
  actionAddr: ScAddr,
  nrelResultAddr: ScAddr,
  options?: ScRpcCallOptions,
): Promise<ScAddr | null> {
  const matches = await client.searchByTemplate(
    triplesTemplate([
      [
        { type: 'addr', value: actionAddr },
        { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
        { type: 'type', value: ScType.Unknown, alias: '_result' },
      ],
      [
        { type: 'addr', value: nrelResultAddr },
        { type: 'type', value: ScType.VarPermPosArc },
        { type: 'alias', value: '_arc' },
      ],
    ]),
    undefined,
    options,
  );
  for (const match of matches) {
    const addr = getAliasAddr(match, '_result', 2);
    if (addr > 0) return addr;
  }
  return null;
}

/** Returns true strictly for constant non-link sc-nodes (excludes `ConstNodeLink`, variables, and connectors). */
export function isValidActionClassScType(scType: ScType | undefined): boolean {
  return scType !== undefined && scType.value !== 0 && scType.isNode() && !scType.isLink() && scType.isConst();
}

/** Discovers `information_action` / `action` subclasses transitively via `nrel_inclusion` and hydrates labels read-only. */
export async function listDiscoverableActionClasses(
  client: ScActionRunnerPort,
  keynodes: KeynodeCache,
  concurrency: number,
  options?: ListActionClassesOptions,
): Promise<ActionClassInfo[]> {
  const limit = Math.min(MAX_ACTION_CLASSES_LIMIT, clampFiniteInt(options?.limit, DEFAULT_MAX_ACTION_CLASSES, 1));
  const languages = options?.languages ?? DEFAULT_ACTION_LANGUAGES;
  const foundRoots = await keynodes.findKeynodes(['nrel_inclusion', 'information_action', 'action'], options);
  const nrelInclusion = foundRoots.get('nrel_inclusion') ?? 0;
  const roots = [foundRoots.get('information_action') ?? 0, foundRoots.get('action') ?? 0].filter((a) => a > 0);
  if (nrelInclusion <= 0 || roots.length === 0) return [];

  const visited = new Set<ScAddr>(roots);
  const rawElements = new Map<ScAddr, RawPulledElement>();
  let frontier: ScAddr[] = [...roots];

  for (
    let depth = 0;
    depth < MAX_ACTION_CLASS_BFS_DEPTH && frontier.length > 0 && rawElements.size < MAX_ACTION_CLASS_CANDIDATES;
    depth++
  ) {
    const levelCandidates: ScAddr[] = [];
    for (const parentAddr of frontier) {
      const matches = await client.searchByTemplate(
        triplesTemplate([
          [
            { type: 'addr', value: parentAddr },
            { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
            { type: 'type', value: ScType.Unknown, alias: '_cls' },
          ],
          [
            { type: 'addr', value: nrelInclusion },
            { type: 'type', value: ScType.VarPermPosArc },
            { type: 'alias', value: '_arc' },
          ],
        ]),
        undefined,
        options,
      );
      for (const match of matches) {
        const clsAddr = getAliasAddr(match, '_cls', 2);
        if (clsAddr > 0 && !visited.has(clsAddr)) {
          visited.add(clsAddr);
          levelCandidates.push(clsAddr);
        }
      }
    }
    if (levelCandidates.length === 0) break;

    const types = await client.checkElements(levelCandidates, options);
    const nextFrontier: ScAddr[] = [];
    for (let i = 0; i < levelCandidates.length && rawElements.size < MAX_ACTION_CLASS_CANDIDATES; i++) {
      const addr = levelCandidates[i]!;
      const scType = types[i];
      if (!isValidActionClassScType(scType)) continue;
      rawElements.set(addr, makeRawElement(addr, scType!));
      nextFrontier.push(addr);
    }
    frontier = nextFrontier;
  }

  if (rawElements.size === 0) return [];

  const service = await loadPullServiceKeynodes(keynodes, languages, options);
  await hydrateRawPulledGraph(client, rawElements, service, concurrency, [], options);

  const classes: ActionClassInfo[] = [];
  for (const raw of rawElements.values()) {
    const mainIdtfs: Record<string, string> = {};
    for (const [lang, entry] of raw.mainIdtfs) {
      if (lang === '__proto__' || lang === 'constructor' || lang === 'prototype') continue;
      Object.defineProperty(mainIdtfs, lang, {
        value: entry.text,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    classes.push({ addr: raw.addr, systemIdtf: raw.systemIdtf ?? '', mainIdtfs });
  }

  classes.sort((a, b) => {
    const labelA = a.mainIdtfs['lang_ru'] ?? a.mainIdtfs['lang_en'] ?? a.systemIdtf;
    const labelB = b.mainIdtfs['lang_ru'] ?? b.mainIdtfs['lang_en'] ?? b.systemIdtf;
    return labelA.localeCompare(labelB) || a.addr - b.addr;
  });
  return classes.slice(0, limit);
}

/** Runs `ActionRunner.runAction` with engine `existingIdByAddr`/`ledger` forwarding and post-pull watch sync. */
export async function executeGuardedAction(params: {
  readonly actionClassAddrOrIdtf: ScAddr | string;
  readonly options: ActionRunOptions | undefined;
  readonly actionRunner: ActionRunner;
  readonly awaitReconnect: () => Promise<void>;
  readonly getEpoch: () => number;
  readonly getStatus: () => ScConnectionStatus;
  readonly tracked: TrackedProjectionStore;
  readonly ledger: AuxAddrLedger;
  readonly autoWatch: boolean;
  readonly reconcileWatches: (options?: ScRpcCallOptions) => Promise<void>;
}): Promise<ActionRunResult> {
  await params.awaitReconnect();
  const epoch = params.getEpoch();
  const pullOptions = {
    ...params.options?.pullOptions,
    existingIdByAddr: params.options?.pullOptions?.existingIdByAddr ?? params.tracked.idByAddr,
    ledger: params.options?.pullOptions?.ledger ?? params.ledger,
  };
  const result = await params.actionRunner.runAction(params.actionClassAddrOrIdtf, {
    ...params.options,
    pullOptions,
  });
  if (epoch !== params.getEpoch() || result.resultPull === undefined) return result;
  if (params.options?.watchResult === false) return result;
  params.tracked.mergeProjection(result.resultPull.projection);
  if (params.autoWatch && params.getStatus() === 'connected') {
    await params.reconcileWatches();
  }
  return result;
}
