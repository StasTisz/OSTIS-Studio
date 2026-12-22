/*
 * Race-free OSTIS 0.10 `ScAction` invocation and action-class discovery (`src/ostis/`).
 * Follows `sc-machine/sc_action.cpp:206-240`: subscribes `AfterGenerateIncomingArc` on
 * `actionNode` BEFORE emitting `action_initiated -> actionNode`, waits for `action_finished`
 * (always emitted last, after `nrel_result` and `action_finished_*`), runs a post-init race
 * check, reads status + `nrel_result`, and always destroys the subscription in `finally`.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr, ScConnectionStatus } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import {
  buildActionConstruction,
  hasIncomingActionMembership,
  listDiscoverableActionClasses,
  normalizeActionTimeoutMs,
  readActionResultAddr,
  validateActionTargetSpec,
} from './actionRunnerHelpers.ts';
import type { GraphPuller, PullOptions, PullResult } from './graphPuller.ts';
import { clampFiniteInt, type ScGraphPullPort } from './graphPullHydration.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { createDefaultScheduler } from './transportHelpers.ts';
import {
  isValidScEventId,
  SC_EVENT_TYPE,
  ScServerError,
  type OstisScheduler,
  type OstisTimerHandle,
  type ScConstructionItem,
  type ScEventCreateSpec,
  type ScRpcCallOptions,
  type ScWireEventListener,
} from './types.ts';
import { isValidScAddr, MAX_TIMER_DELAY_MS } from './wireValidation.ts';

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

/** Canonical completion status reported by an OSTIS 0.10 `sc-agent` on `action_finished`. */
export type ActionRunStatus = 'successfully' | 'unsuccessfully' | 'with_error' | 'unknown';

/** Metadata for a discoverable action class (`action` / `information_action` subclass). */
export interface ActionClassInfo {
  readonly addr: ScAddr;
  readonly systemIdtf: string;
  readonly mainIdtfs: Readonly<Record<string, string>>;
}

/** Options for `ActionRunner.listActionClasses`. */
export interface ListActionClassesOptions extends ScRpcCallOptions {
  /** Maximum number of action classes returned (default `64`). */
  readonly limit?: number;
  /** Languages hydrated for human-readable labels (default `['lang_ru', 'lang_en']`). */
  readonly languages?: readonly string[];
}

/** Options for `ActionRunner.runAction`. */
export interface ActionRunOptions extends ScRpcCallOptions {
  /** Ordered action arguments bound via `rrel_1`, `rrel_2`, ... (each an `ScAddr` or `system_idtf`). */
  readonly args?: readonly (ScAddr | string)[];
  /** Maximum time in ms to wait for `action_finished` before rejecting with `TRANSPORT_TIMEOUT` (default `30_000`). */
  readonly timeoutMs?: number;
  /** Automatically pull `nrel_result` when present (default `true`). */
  readonly pullResult?: boolean;
  /** Pull options forwarded to `GraphPuller` when pulling `nrel_result`. */
  readonly pullOptions?: PullOptions;
}

/** Result of a completed `ActionRunner.runAction` call. */
export interface ActionRunResult {
  readonly actionAddr: ScAddr;
  readonly actionClassAddr: ScAddr;
  readonly actionClassIdtf: string;
  readonly status: ActionRunStatus;
  readonly resultAddr: ScAddr | null;
  readonly resultPull?: PullResult;
  readonly warnings: readonly string[];
}

/** Narrow protocol surface consumed by `ActionRunner` (implemented by `ScProtocolClient`). */
export interface ScActionRunnerPort extends ScGraphPullPort {
  createElements(items: readonly ScConstructionItem[], options?: ScRpcCallOptions): Promise<ScAddr[]>;
  createEvents(specs: readonly ScEventCreateSpec[], options?: ScRpcCallOptions): Promise<number[]>;
  destroyEvents(eventIds: readonly number[], options?: ScRpcCallOptions): Promise<boolean>;
  subscribeEvent(listener: ScWireEventListener): () => void;
}

/** Configuration options for `ActionRunner`. */
export interface ActionRunnerOptions {
  readonly scheduler?: OstisScheduler;
  /** Optional transport lifecycle hook to fail fast if the WebSocket drops mid-action. */
  readonly subscribeStatus?: (listener: (status: ScConnectionStatus) => void) => () => void;
  /** Default completion timeout in ms when `ActionRunOptions.timeoutMs` is omitted (default `30_000`). */
  readonly defaultTimeoutMs?: number;
  /** Concurrency limit when hydrating discovered action class labels (default `12`). */
  readonly concurrency?: number;
}

/**
 * Race-free `ScAction` runner and action-class explorer over `ScProtocolClient`, `KeynodeCache`, and `GraphPuller`.
 */
export class ActionRunner {
  private readonly client: ScActionRunnerPort;
  private readonly keynodes: KeynodeCache;
  private readonly puller: GraphPuller;
  private readonly scheduler: OstisScheduler;
  private readonly subscribeStatus?: (listener: (status: ScConnectionStatus) => void) => () => void;
  private readonly defaultTimeoutMs: number;
  private readonly concurrency: number;

  constructor(client: ScActionRunnerPort, keynodes: KeynodeCache, puller: GraphPuller, options?: ActionRunnerOptions) {
    this.client = client;
    this.keynodes = keynodes;
    this.puller = puller;
    this.scheduler = options?.scheduler ?? createDefaultScheduler();
    this.subscribeStatus = options?.subscribeStatus;
    this.defaultTimeoutMs =
      options?.defaultTimeoutMs !== undefined &&
      Number.isFinite(options.defaultTimeoutMs) &&
      options.defaultTimeoutMs > 0
        ? Math.min(MAX_TIMER_DELAY_MS, Math.max(1, Math.floor(options.defaultTimeoutMs)))
        : DEFAULT_ACTION_TIMEOUT_MS;
    this.concurrency = clampFiniteInt(options?.concurrency, 12, 1);
  }

  /**
   * Lists discoverable action classes (`information_action` and `action` subclasses via `nrel_inclusion`)
   * read-only with hydrated `system_idtf` and `nrel_main_idtf` labels.
   */
  listActionClasses(options?: ListActionClassesOptions): Promise<ActionClassInfo[]> {
    return listDiscoverableActionClasses(this.client, this.keynodes, this.concurrency, options);
  }

  /**
   * Executes an OSTIS 0.10 `sc-agent` action without subscription races, waits for `action_finished`,
   * reads completion status + `nrel_result`, optionally pulls the result graph, and always destroys
   * the temporary `ScEvent` subscription in `finally`.
   */
  async runAction(actionClassAddrOrIdtf: ScAddr | string, options?: ActionRunOptions): Promise<ActionRunResult> {
    const classSpec = validateActionTargetSpec(actionClassAddrOrIdtf, 'actionClass');
    const argSpecs = (options?.args ?? []).map((arg, i) => validateActionTargetSpec(arg, `args[${i}]`));
    const timeoutMs = normalizeActionTimeoutMs(options?.timeoutMs, this.defaultTimeoutMs);
    const rpcOptions: ScRpcCallOptions | undefined =
      options?.timeoutMs !== undefined ? { timeoutMs: Math.min(timeoutMs, 15_000) } : undefined;

    // 1. Resolve all required keynodes and arguments read-only before mutating sc-memory.
    const rrelIdtfs = argSpecs.map((_, i) => `rrel_${i + 1}`);
    const resolved = await this.keynodes.findKeynodes(
      [
        'action',
        'action_initiated',
        'action_finished',
        'action_finished_successfully',
        'action_finished_unsuccessfully',
        'action_finished_with_error',
        'nrel_result',
        ...rrelIdtfs,
        ...(classSpec.kind === 'idtf' ? [classSpec.idtf] : []),
        ...argSpecs
          .filter((s): s is { readonly kind: 'idtf'; readonly idtf: string } => s.kind === 'idtf')
          .map((s) => s.idtf),
      ],
      rpcOptions,
    );

    const actionRootAddr = resolved.get('action') ?? 0;
    const actionInitiatedAddr = resolved.get('action_initiated') ?? 0;
    const actionFinishedAddr = resolved.get('action_finished') ?? 0;
    if (actionRootAddr <= 0 || actionInitiatedAddr <= 0 || actionFinishedAddr <= 0) {
      throw new ScServerError(
        'RPC_ERROR',
        'Required OSTIS action keynodes (action, action_initiated, action_finished) were not found in sc-memory',
      );
    }

    const actionClassAddr = classSpec.kind === 'addr' ? classSpec.addr : (resolved.get(classSpec.idtf) ?? 0);
    if (actionClassAddr <= 0) {
      throw new ScServerError(
        'RPC_ERROR',
        `Action class "${classSpec.kind === 'idtf' ? classSpec.idtf : String(classSpec.addr)}" was not found in sc-memory`,
      );
    }

    const resolvedArgAddrs: ScAddr[] = [];
    const rrelAddrs: ScAddr[] = [];
    for (let i = 0; i < argSpecs.length; i++) {
      const rrelIdtf = rrelIdtfs[i]!;
      const rrelAddr = resolved.get(rrelIdtf) ?? 0;
      if (rrelAddr <= 0) {
        throw new ScServerError('RPC_ERROR', `Role relation "${rrelIdtf}" was not found in sc-memory`);
      }
      rrelAddrs.push(rrelAddr);
      const spec = argSpecs[i]!;
      const argAddr = spec.kind === 'addr' ? spec.addr : (resolved.get(spec.idtf) ?? 0);
      if (argAddr <= 0) {
        throw new ScServerError(
          'RPC_ERROR',
          `Action argument ${rrelIdtf} ("${spec.kind === 'idtf' ? spec.idtf : String(spec.addr)}") was not found in sc-memory`,
        );
      }
      resolvedArgAddrs.push(argAddr);
    }

    // Verify any caller-supplied numeric ScAddrs exist in sc-memory before mutating via createElements.
    const numericChecks: Array<{ readonly addr: ScAddr; readonly label: string }> = [];
    if (classSpec.kind === 'addr') {
      numericChecks.push({ addr: classSpec.addr, label: `Action class @${classSpec.addr}` });
    }
    for (let i = 0; i < argSpecs.length; i++) {
      const spec = argSpecs[i]!;
      if (spec.kind === 'addr') {
        numericChecks.push({ addr: spec.addr, label: `Action argument ${rrelIdtfs[i]!} (@${spec.addr})` });
      }
    }
    if (numericChecks.length > 0) {
      const checkedTypes = await this.client.checkElements(
        numericChecks.map((c) => c.addr),
        rpcOptions,
      );
      for (let i = 0; i < numericChecks.length; i++) {
        if ((checkedTypes[i]?.value ?? 0) === 0) {
          throw new ScServerError('RPC_ERROR', `${numericChecks[i]!.label} was not found in sc-memory`);
        }
      }
    }

    // 2. Construct the action node, class membership, and rrel_1..rrel_N argument arcs (not initiated yet).
    const construction = buildActionConstruction(actionRootAddr, actionClassAddr, resolvedArgAddrs, rrelAddrs);
    const createdAddrs = await this.client.createElements(construction, rpcOptions);
    const actionAddr = createdAddrs[0] ?? 0;
    if (!isValidScAddr(actionAddr, false)) {
      throw new ScServerError('PROTOCOL_ERROR', 'create_elements did not return a valid action node ScAddr');
    }

    // 3. Subscribe BEFORE emitting `action_initiated -> actionNode` so fast agents cannot race past us.
    let eventId: number | null = null;
    let finished = false;
    let resolveFinished: (() => void) | null = null;
    let rejectFinished: ((err: Error) => void) | null = null;
    let timeoutHandle: OstisTimerHandle | null = null;

    const finishedPromise = new Promise<void>((res, rej) => {
      resolveFinished = res;
      rejectFinished = rej;
    });
    void finishedPromise.catch(() => undefined);

    const markFinished = (): void => {
      if (finished) return;
      finished = true;
      resolveFinished?.();
    };
    const failFinished = (err: Error): void => {
      if (finished) return;
      finished = true;
      rejectFinished?.(err);
    };

    const unsubEvent = this.client.subscribeEvent((frame) => {
      if (
        eventId !== null &&
        frame.eventId === eventId &&
        frame.subscribedAddr === actionAddr &&
        frame.otherAddr === actionFinishedAddr
      ) {
        markFinished();
      }
    });
    const unsubStatus = this.subscribeStatus?.((nextStatus) => {
      if (nextStatus === 'disconnected' || nextStatus === 'reconnecting' || nextStatus === 'error') {
        failFinished(
          new ScServerError('TRANSPORT_CLOSED', `Connection lost (${nextStatus}) while waiting for action_finished`),
        );
      }
    });

    try {
      const [createdEventId] = await this.client.createEvents(
        [{ type: SC_EVENT_TYPE.AfterGenerateIncomingArc, addr: actionAddr }],
        rpcOptions,
      );
      if (createdEventId === undefined || !isValidScEventId(createdEventId)) {
        throw new ScServerError('PROTOCOL_ERROR', 'events.create did not return a valid ScEvent subscription ID');
      }
      eventId = createdEventId;

      timeoutHandle = this.scheduler.setTimeout(() => {
        failFinished(
          new ScServerError(
            'TRANSPORT_TIMEOUT',
            `Action "${classSpec.kind === 'idtf' ? classSpec.idtf : `@${actionClassAddr}`}" timed out after ${timeoutMs} ms`,
          ),
        );
      }, timeoutMs);

      await this.client.createElements(
        [
          {
            el: 'edge',
            type: ScType.ConstPermPosArc,
            src: { type: 'addr', value: actionInitiatedAddr },
            trg: { type: 'addr', value: actionAddr },
          },
        ],
        rpcOptions,
      );

      if (!finished && (await hasIncomingActionMembership(this.client, actionFinishedAddr, actionAddr, rpcOptions))) {
        markFinished();
      }

      await finishedPromise;
    } finally {
      if (timeoutHandle !== null) {
        this.scheduler.clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      unsubEvent();
      unsubStatus?.();
      if (eventId !== null) {
        try {
          await this.client.destroyEvents([eventId]);
        } catch (cleanupErr) {
          void cleanupErr;
        }
      }
    }

    // 4. Read completion status and `nrel_result` (guaranteed written before `action_finished`).
    const warnings: string[] = [];
    const status = await this.readCompletionStatus(
      actionAddr,
      resolved.get('action_finished_successfully') ?? 0,
      resolved.get('action_finished_unsuccessfully') ?? 0,
      resolved.get('action_finished_with_error') ?? 0,
      rpcOptions,
    );

    const nrelResultAddr = resolved.get('nrel_result') ?? 0;
    const resultAddr =
      nrelResultAddr > 0 ? await readActionResultAddr(this.client, actionAddr, nrelResultAddr, rpcOptions) : null;
    const resultPull =
      resultAddr !== null && options?.pullResult !== false
        ? await this.pullActionResult(resultAddr, options?.pullOptions, warnings)
        : undefined;

    return {
      actionAddr,
      actionClassAddr,
      actionClassIdtf: classSpec.kind === 'idtf' ? classSpec.idtf : '',
      status,
      resultAddr,
      ...(resultPull !== undefined ? { resultPull } : {}),
      warnings,
    };
  }

  private async readCompletionStatus(
    actionAddr: ScAddr,
    successfullyAddr: ScAddr,
    unsuccessfullyAddr: ScAddr,
    withErrorAddr: ScAddr,
    options?: ScRpcCallOptions,
  ): Promise<ActionRunStatus> {
    const [ok, fail, err] = await Promise.all([
      hasIncomingActionMembership(this.client, successfullyAddr, actionAddr, options),
      hasIncomingActionMembership(this.client, unsuccessfullyAddr, actionAddr, options),
      hasIncomingActionMembership(this.client, withErrorAddr, actionAddr, options),
    ]);
    if (err) return 'with_error';
    if (ok) return 'successfully';
    if (fail) return 'unsuccessfully';
    return 'unknown';
  }

  private async pullActionResult(
    resultAddr: ScAddr,
    pullOptions: PullOptions | undefined,
    warnings: string[],
  ): Promise<PullResult | undefined> {
    try {
      const [resultType] = await this.client.checkElements([resultAddr], pullOptions);
      if (resultType === undefined || resultType.value === 0) return undefined;
      if (resultType.isStructure()) {
        const pulled = await this.puller.pullStructure(resultAddr, pullOptions);
        if (pulled.projection.elements.size > 0) return pulled;
      }
      return await this.puller.hydrateAddrs([resultAddr], pullOptions);
    } catch (err) {
      warnings.push(`Could not pull nrel_result @${resultAddr}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
