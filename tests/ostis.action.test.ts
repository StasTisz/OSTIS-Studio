/*
 * Phase 2.4 tests for `ActionRunner` (`src/ostis/actionRunner.ts` + `actionRunnerHelpers.ts`)
 * and `OstisSyncEngine.listActionClasses` / `runAction`.
 * Covers all 4 completion statuses (`successfully`, `unsuccessfully`, `with_error`, `unknown`),
 * structure & scalar `nrel_result` pull, post-init race safety, timeout & boundary clamping,
 * mid-action transport drop, pre-mutation validation/RPC errors, and `0` leaked subscriptions.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScAddr } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/scType.ts';
import {
  ActionRunner,
  OstisSyncEngine,
  SC_EVENT_TYPE,
  ScServerError,
  type ActionRunStatus,
} from '../src/ostis/index.ts';
import { MAX_TIMER_DELAY_MS } from '../src/ostis/wireValidation.ts';
import { MockScMemory } from './helpers/mockScMemory.ts';
import { FakeScheduler, type CapturedWireFrame } from './helpers/mockScSocket.ts';

function seedActionKeynodes(mem: MockScMemory): {
  action: ScAddr;
  actionInitiated: ScAddr;
  actionFinished: ScAddr;
  actionFinishedSuccessfully: ScAddr;
  actionFinishedUnsuccessfully: ScAddr;
  actionFinishedWithError: ScAddr;
  informationAction: ScAddr;
  nrelResult: ScAddr;
  rrel1: ScAddr;
  rrel2: ScAddr;
} {
  return {
    action: mem.seedKeynode('action', ScType.ConstNodeClass),
    actionInitiated: mem.seedKeynode('action_initiated', ScType.ConstNodeClass),
    actionFinished: mem.seedKeynode('action_finished', ScType.ConstNodeClass),
    actionFinishedSuccessfully: mem.seedKeynode('action_finished_successfully', ScType.ConstNodeClass),
    actionFinishedUnsuccessfully: mem.seedKeynode('action_finished_unsuccessfully', ScType.ConstNodeClass),
    actionFinishedWithError: mem.seedKeynode('action_finished_with_error', ScType.ConstNodeClass),
    informationAction: mem.seedKeynode('information_action', ScType.ConstNodeClass),
    nrelResult: mem.seedKeynode('nrel_result', ScType.ConstNodeNonRole),
    rrel1: mem.seedKeynode('rrel_1', ScType.ConstNodeRole),
    rrel2: mem.seedKeynode('rrel_2', ScType.ConstNodeRole),
  };
}

function isInitiateFrame(frame: CapturedWireFrame, actionInitiatedAddr: ScAddr): ScAddr | null {
  if (frame.type !== 'create_elements' || !Array.isArray(frame.payload)) return null;
  if (frame.payload.length !== 1) return null;
  const item = frame.payload[0] as Record<string, unknown> | undefined;
  if (item?.['el'] !== 'edge') return null;
  const src = item['src'] as { type?: string; value?: number } | undefined;
  const trg = item['trg'] as { type?: string; value?: number } | undefined;
  if (
    src?.type === 'addr' &&
    src.value === actionInitiatedAddr &&
    trg?.type === 'addr' &&
    typeof trg.value === 'number'
  ) {
    return trg.value;
  }
  return null;
}

test('ActionRunner: happy path (`successfully`) subscribes BEFORE action_initiated, binds rrel_1..2, pulls structure nrel_result, and leaks 0 subscriptions', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  const actionClass = mem.seedKeynode('action_find_related', ScType.ConstNodeClass);
  const arg1 = mem.seedKeynode('concept_ostis_system', ScType.ConstNodeClass);
  const arg2 = mem.seedKeynode('concept_knowledge_base', ScType.ConstNodeClass);

  // Build result structure returned by the simulated C++ sc-agent.
  const resultStruct = mem.seedNode(ScType.ConstNodeStructure);
  const resNodeA = mem.seedKeynode('res_concept_alpha', ScType.ConstNodeClass);
  mem.seedMainIdtf(resNodeA, 'lang_ru', 'Концепт Альфа');
  const resNodeB = mem.seedKeynode('res_concept_beta', ScType.ConstNode);
  const resArc = mem.seedEdge(ScType.ConstPermPosArc, resNodeA, resNodeB);
  mem.seedEdge(ScType.ConstPermPosArc, resultStruct, resNodeA);
  mem.seedEdge(ScType.ConstPermPosArc, resultStruct, resNodeB);
  mem.seedEdge(ScType.ConstPermPosArc, resultStruct, resArc);

  let activeSubsAtInit = -1;
  let capturedActionAddr = 0;
  mem.onBeforeWireReply = (frame) => {
    const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
    if (actionAddr === null) return;
    capturedActionAddr = actionAddr;
    activeSubsAtInit = mem.activeEvents.size;
    // Deliver nrel_result -> action_finished_successfully -> action_finished (strict sc-machine order!)
    queueMicrotask(() => {
      const resRelArc = mem.seedEdge(ScType.ConstCommonArc, actionAddr, resultStruct);
      mem.seedEdge(ScType.ConstPermPosArc, kn.nrelResult, resRelArc);
      mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, actionAddr);
      mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, actionAddr);
    });
  };

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');
    const result = await engine.runAction('action_find_related', {
      args: [arg1, 'concept_knowledge_base'],
      timeoutMs: 5_000,
    });

    assert.equal(activeSubsAtInit, 1, 'AfterGenerateIncomingArc subscription must exist BEFORE action_initiated');
    assert.equal(result.actionAddr, capturedActionAddr);
    assert.equal(result.actionClassAddr, actionClass);
    assert.equal(result.actionClassIdtf, 'action_find_related');
    assert.equal(result.status, 'successfully');
    assert.equal(result.resultAddr, resultStruct);
    assert.ok(result.resultPull !== undefined, 'result structure must be pulled');
    assert.equal(result.warnings.length, 0);

    // Verify full semantics of pulled nrel_result structure (Rule 6: no proxy asserts).
    const pulledElements = [...result.resultPull.projection.elements.values()];
    const pulledAlpha = pulledElements.find((e) => e.systemIdtf === 'res_concept_alpha');
    const pulledBeta = pulledElements.find((e) => e.systemIdtf === 'res_concept_beta');
    const pulledArc = pulledElements.find((e) => e.kind === 'pair');
    assert.ok(pulledAlpha !== undefined);
    assert.equal(pulledAlpha.mainIdtfs['lang_ru'], 'Концепт Альфа');
    assert.ok(pulledBeta !== undefined);
    assert.ok(pulledArc !== undefined);
    assert.equal(pulledArc.beginId, pulledAlpha.id);
    assert.equal(pulledArc.endId, pulledBeta.id);

    // Verify rrel_1 and rrel_2 argument arcs were constructed on actionAddr.
    const arg1Matches = await mem.searchByTemplate({
      kind: 'triples',
      triples: [
        [
          { type: 'addr', value: capturedActionAddr },
          { type: 'type', value: ScType.VarPermPosArc, alias: '_a' },
          { type: 'addr', value: arg1 },
        ],
        [
          { type: 'addr', value: kn.rrel1 },
          { type: 'type', value: ScType.VarPermPosArc },
          { type: 'alias', value: '_a' },
        ],
      ],
    });
    const arg2Matches = await mem.searchByTemplate({
      kind: 'triples',
      triples: [
        [
          { type: 'addr', value: capturedActionAddr },
          { type: 'type', value: ScType.VarPermPosArc, alias: '_a' },
          { type: 'addr', value: arg2 },
        ],
        [
          { type: 'addr', value: kn.rrel2 },
          { type: 'type', value: ScType.VarPermPosArc },
          { type: 'alias', value: '_a' },
        ],
      ],
    });
    assert.equal(arg1Matches.length, 1);
    assert.equal(arg2Matches.length, 1);

    assert.equal(mem.activeEvents.size, 0, 'action subscription must be destroyed in finally');
    assert.equal(scheduler.pendingCount, 0, 'action timeout timer must be cleared in finally');
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner: reports unsuccessfully, with_error, unknown statuses and hydrates scalar (non-structure) nrel_result', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  const actionClass = mem.seedKeynode('action_status_probe', ScType.ConstNodeClass);
  const scalarLink = mem.seedLink(ScType.ConstNodeLink, 'Ответ агента: 42', 'string');

  const cases: ReadonlyArray<{
    readonly expected: ActionRunStatus;
    readonly statusAddr: ScAddr | null;
    readonly attachScalarResult: boolean;
  }> = [
    { expected: 'unsuccessfully', statusAddr: kn.actionFinishedUnsuccessfully, attachScalarResult: false },
    { expected: 'with_error', statusAddr: kn.actionFinishedWithError, attachScalarResult: false },
    { expected: 'unknown', statusAddr: null, attachScalarResult: true },
  ];

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');
    for (const c of cases) {
      mem.onBeforeWireReply = (frame) => {
        const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
        if (actionAddr === null) return;
        queueMicrotask(() => {
          if (c.attachScalarResult) {
            const relArc = mem.seedEdge(ScType.ConstCommonArc, actionAddr, scalarLink);
            mem.seedEdge(ScType.ConstPermPosArc, kn.nrelResult, relArc);
          }
          if (c.statusAddr !== null) {
            mem.emitExternalCreateEdge(ScType.ConstPermPosArc, c.statusAddr, actionAddr);
          }
          mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, actionAddr);
        });
      };

      const res = await engine.runAction(actionClass, { timeoutMs: 2_000 });
      assert.equal(res.status, c.expected);
      assert.equal(mem.activeEvents.size, 0);
      if (c.attachScalarResult) {
        assert.equal(res.resultAddr, scalarLink);
        assert.ok(res.resultPull !== undefined);
        const linkEl = [...res.resultPull.projection.elements.values()].find((e) => e.scAddr === scalarLink);
        assert.ok(linkEl !== undefined);
        assert.equal(linkEl.content?.data, 'Ответ агента: 42');
      } else {
        assert.equal(res.resultAddr, null);
      }
    }
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner: post-init race check resolves even if agent finishes synchronously without delivering ScEvent frame', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  mem.seedKeynode('action_instant', ScType.ConstNodeClass);
  mem.eventDeliveryMode = 'manual'; // Never deliver server ScEvent frames automatically!

  mem.onBeforeWireReply = (frame) => {
    const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
    if (actionAddr === null) return;
    // Agent finishes synchronously BEFORE create_elements even replies!
    mem.seedEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, actionAddr);
    mem.seedEdge(ScType.ConstPermPosArc, kn.actionFinished, actionAddr);
  };

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');
    const res = await engine.runAction('action_instant', { timeoutMs: 2_000 });
    assert.equal(res.status, 'successfully');
    assert.equal(mem.activeEvents.size, 0, 'subscription must still be cleaned up in finally');
    assert.equal(scheduler.pendingCount, 0);
  } finally {
    await engine.dispose();
  }
});

async function flushMicrotasksUntil(pred: () => boolean, maxTicks = 60): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (pred()) return;
    await Promise.resolve();
  }
}

test('ActionRunner: timeout rejects with TRANSPORT_TIMEOUT, clamps > MAX_TIMER_DELAY_MS, transport drop fails fast, and leaks 0 subscriptions/timers', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  mem.seedKeynode('action_stalled', ScType.ConstNodeClass);

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
    transportOptions: { autoReconnect: false },
  });

  try {
    await engine.connect('ws://mock:8090');

    // 1. Timeout path cleans up subscription and timer cleanly.
    const timedOutRun = engine.runAction('action_stalled', { timeoutMs: 1_500 });
    void timedOutRun.catch(() => undefined);
    await flushMicrotasksUntil(() => mem.activeEvents.size === 1 && scheduler.pendingCount > 0);
    assert.equal(mem.activeEvents.size, 1);
    scheduler.advanceBy(1_500);
    await assert.rejects(
      () => timedOutRun,
      (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_TIMEOUT' && /1500 ms/.test(err.message),
    );
    assert.equal(mem.activeEvents.size, 0, 'timeout must destroy server subscription in finally');
    assert.equal(scheduler.pendingCount, 0);

    // 2. Boundary timeoutMs > MAX_TIMER_DELAY_MS is clamped rather than overflowing 32-bit setTimeout (Rule 2 & 6).
    const delaysBeforeClamp = scheduler.recordedDelays.length;
    const hugeTimeoutRun = engine.runAction('action_stalled', { timeoutMs: MAX_TIMER_DELAY_MS + 500_000 });
    void hugeTimeoutRun.catch(() => undefined);
    await flushMicrotasksUntil(
      () =>
        mem.activeEvents.size === 1 && scheduler.recordedDelays.slice(delaysBeforeClamp).includes(MAX_TIMER_DELAY_MS),
    );
    const clampDelays = scheduler.recordedDelays.slice(delaysBeforeClamp);
    assert.ok(
      clampDelays.includes(MAX_TIMER_DELAY_MS),
      `Expected clamped timer delay === ${MAX_TIMER_DELAY_MS}, got ${JSON.stringify(clampDelays)}`,
    );
    assert.ok(
      clampDelays.every((d) => d <= MAX_TIMER_DELAY_MS),
      `No scheduled timer delay may exceed MAX_TIMER_DELAY_MS, got ${JSON.stringify(clampDelays)}`,
    );
    // Complete action cleanly via external event and confirm 0 leaks.
    const subscribedActionAddr = [...mem.activeEvents.values()][0]!.addr;
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, subscribedActionAddr);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, subscribedActionAddr);
    const hugeTimeoutRes = await hugeTimeoutRun;
    assert.equal(hugeTimeoutRes.status, 'successfully');
    assert.equal(mem.activeEvents.size, 0);
    assert.equal(scheduler.pendingCount, 0);

    // 3. Transport drop mid-action fails immediately with TRANSPORT_CLOSED and returns orphaned eventId for cleanup (C1).
    mem.onBeforeWireReply = undefined;
    const droppedRun = engine.runAction('action_stalled', { timeoutMs: 30_000 });
    void droppedRun.catch(() => undefined);
    await flushMicrotasksUntil(() => mem.activeEvents.size === 1 && scheduler.pendingCount > 0);
    mem.simulateNetworkDrop(1006, 'server crashed');
    await assert.rejects(
      () => droppedRun,
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED' && /Connection lost/.test(err.message),
    );
    assert.equal(scheduler.pendingCount, 0);
    // Reconnecting to the same server URL cleans up the orphaned ScEvent subscription (C1)!
    await engine.connect('ws://mock:8090');
    assert.equal(mem.activeEvents.size, 0, 'C1: same-URL reconnect after drop must destroy orphaned action eventId');
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner: rejects invalid inputs and missing keynodes/args BEFORE any sc-memory mutation', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');
    const runner: ActionRunner = engine.actionRunner;
    const beforeCreates = mem.rpcCounts.createElements;

    // Invalid actionClass & timeoutMs validation errors (0 RPC mutations).
    for (const badTarget of [0, -5, 2 ** 32, '', 'bad space', 'кириллица']) {
      await assert.rejects(
        () => runner.runAction(badTarget),
        (err: unknown) => err instanceof ScServerError && err.code === 'VALIDATION_ERROR',
      );
    }
    for (const badTimeout of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => runner.runAction('action_x', { timeoutMs: badTimeout }),
        (err: unknown) =>
          err instanceof ScServerError && err.code === 'VALIDATION_ERROR' && /timeoutMs/.test(err.message),
      );
    }

    // Missing core action_initiated / action_finished keynodes -> RPC_ERROR with 0 createElements.
    await assert.rejects(
      () => runner.runAction('action_missing_core'),
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'RPC_ERROR' && /action_initiated/.test(err.message),
    );

    // Seed core keynodes, then test missing actionClass and missing arg / missing rrel_3.
    seedActionKeynodes(mem);
    await assert.rejects(
      () => runner.runAction('action_does_not_exist'),
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'RPC_ERROR' && /action_does_not_exist/.test(err.message),
    );
    mem.seedKeynode('action_valid', ScType.ConstNodeClass);
    await assert.rejects(
      () => runner.runAction('action_valid', { args: ['missing_arg_idtf'] }),
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'RPC_ERROR' && /missing_arg_idtf/.test(err.message),
    );
    const a1 = mem.seedKeynode('a1', ScType.ConstNode);
    const a2 = mem.seedKeynode('a2', ScType.ConstNode);
    const a3 = mem.seedKeynode('a3', ScType.ConstNode);
    await assert.rejects(
      () => runner.runAction('action_valid', { args: [a1, a2, a3] }),
      (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /rrel_3/.test(err.message),
    );

    assert.equal(mem.rpcCounts.createElements, beforeCreates, 'invalid/missing action specs must perform 0 creates');
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner: listActionClasses discovers nrel_inclusion subclasses with hydrated mainIdtfs and enforces limit boundary', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  const nrelInclusion = mem.seedKeynode('nrel_inclusion', ScType.ConstNodeNonRole);

  const seedSubclass = (parent: ScAddr, idtf: string, ruLabel: string) => {
    const cls = mem.seedKeynode(idtf, ScType.ConstNodeClass);
    mem.seedMainIdtf(cls, 'lang_ru', ruLabel);
    const arc = mem.seedEdge(ScType.ConstCommonArc, parent, cls);
    mem.seedEdge(ScType.ConstPermPosArc, nrelInclusion, arc);
    return cls;
  };

  seedSubclass(kn.informationAction, 'action_search_subclasses', 'Поиск подклассов');
  seedSubclass(kn.informationAction, 'action_check_structure', 'Проверка структуры');
  seedSubclass(kn.action, 'action_generate_summary', 'Генерация сводки');
  seedSubclass(kn.action, 'action_alpha_test', 'Альфа тест');

  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler: new FakeScheduler(),
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');
    const all = await engine.listActionClasses();
    assert.equal(all.length, 4);
    assert.deepEqual(
      all.map((c) => c.mainIdtfs['lang_ru']),
      ['Альфа тест', 'Генерация сводки', 'Поиск подклассов', 'Проверка структуры'],
    );
    assert.equal(all[0]!.systemIdtf, 'action_alpha_test');

    // Cross boundary: limit = 2 < 4 available classes.
    const limited = await engine.listActionClasses({ limit: 2 });
    assert.equal(limited.length, 2);
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner: rejects non-existent numeric ScAddr BEFORE createElements, supports concurrent actions, preserves existingIdByAddr in OstisSyncEngine.runAction, and does not starve destroyEvents timeout', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  const clsA = mem.seedKeynode('action_concurrent_a', ScType.ConstNodeClass);
  const clsB = mem.seedKeynode('action_concurrent_b', ScType.ConstNodeClass);
  const existingNode = mem.seedKeynode('shared_canvas_node', ScType.ConstNodeClass);
  const resStructA = mem.seedNode(ScType.ConstNodeStructure);
  mem.seedEdge(ScType.ConstPermPosArc, resStructA, existingNode);
  const resStructB = mem.seedNode(ScType.ConstNodeStructure);
  const extraNodeB = mem.seedKeynode('result_b_only', ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, resStructB, extraNodeB);

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');

    // 1. Non-existent numeric ScAddr (actionClass or arg) must fail BEFORE mutating sc-memory (0 orphan nodes!).
    const createsBefore = mem.rpcCounts.createElements;
    const sizeBefore = mem.size;
    await assert.rejects(
      () => engine.runAction(999_999),
      (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /@999999/.test(err.message),
    );
    await assert.rejects(
      () => engine.runAction(clsA, { args: [888_888] }),
      (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /@888888/.test(err.message),
    );
    assert.equal(mem.rpcCounts.createElements, createsBefore, 'missing numeric ScAddr must perform 0 creates');
    assert.equal(mem.size, sizeBefore, 'missing numeric ScAddr must leak 0 orphan nodes');

    // 2. Track an existing local ID for `existingNode`, then run 2 concurrent actions completing in reverse order.
    await engine.trackProjection({
      elements: new Map([
        [
          'local_shared',
          {
            id: 'local_shared',
            kind: 'node',
            scType: ScType.ConstNodeClass.value,
            systemIdtf: 'shared_canvas_node',
            mainIdtfs: {},
            parentId: '0',
            scAddr: existingNode,
          },
        ],
      ]),
      canonicalIdByElementId: new Map([['local_shared', 'local_shared']]),
      busOwnerByBusId: new Map(),
    });

    const initiatedActions: ScAddr[] = [];
    mem.onBeforeWireReply = (frame) => {
      const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
      if (actionAddr === null) return;
      initiatedActions.push(actionAddr);
      if (initiatedActions.length === 2) {
        const [addrA, addrB] = initiatedActions as [ScAddr, ScAddr];
        queueMicrotask(() => {
          // Complete B first, then A, verifying no cross-completion between concurrent subscriptions.
          const relB = mem.seedEdge(ScType.ConstCommonArc, addrB, resStructB);
          mem.seedEdge(ScType.ConstPermPosArc, kn.nrelResult, relB);
          mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedUnsuccessfully, addrB);
          mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, addrB);

          const relA = mem.seedEdge(ScType.ConstCommonArc, addrA, resStructA);
          mem.seedEdge(ScType.ConstPermPosArc, kn.nrelResult, relA);
          mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, addrA);
          mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, addrA);
        });
      }
    };

    const [resA, resB] = await Promise.all([
      engine.runAction(clsA, { timeoutMs: 5_000 }),
      engine.runAction(clsB, { timeoutMs: 5_000 }),
    ]);

    assert.equal(resA.status, 'successfully');
    assert.equal(resA.resultAddr, resStructA);
    assert.ok(resA.resultPull?.projection.elements.has('local_shared'), 'runAction must preserve tracked local IDs');
    assert.equal(resA.resultPull?.projection.elements.has(`sc_${existingNode}`), false);

    assert.equal(resB.status, 'unsuccessfully');
    assert.equal(resB.resultAddr, resStructB);
    assert.ok(
      [...(resB.resultPull?.projection.elements.values() ?? [])].some((e) => e.scAddr === extraNodeB),
      'second concurrent action must pull its own distinct result structure',
    );
    assert.equal(mem.activeEvents.size, 0);

    // 3. Tiny action timeout must NOT pass tiny timeoutMs to destroyEvents cleanup in finally.
    mem.onBeforeWireReply = undefined;
    const origDestroy = engine.client.destroyEvents.bind(engine.client);
    const seenDestroyOpts: Array<unknown> = [];
    engine.client.destroyEvents = ((ids, opts) => {
      seenDestroyOpts.push(opts);
      return origDestroy(ids, opts);
    }) as typeof engine.client.destroyEvents;

    const shortRun = engine.runAction(clsA, { timeoutMs: 15 });
    void shortRun.catch(() => undefined);
    await flushMicrotasksUntil(() => mem.activeEvents.size === 1 && scheduler.pendingCount > 0);
    scheduler.advanceBy(15);
    await assert.rejects(
      () => shortRun,
      (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_TIMEOUT',
    );
    assert.equal(seenDestroyOpts.length, 1);
    assert.equal(seenDestroyOpts[0], undefined, 'destroyEvents cleanup must not inherit tiny action timeoutMs');
    assert.equal(mem.activeEvents.size, 0);
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner C1: auto-reconnect and failed destroyEvents both clean up orphaned ScEvent subscriptions (0 leaks)', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  mem.seedKeynode('action_orphan_probe', ScType.ConstNodeClass);

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
    transportOptions: { autoReconnect: true, reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 50 },
  });

  try {
    await engine.connect('ws://mock:8090');

    // 1. Mid-action network drop with autoReconnect -> reconnect reconciliation destroys orphaned eventId!
    const droppedRun = engine.runAction('action_orphan_probe', { timeoutMs: 10_000 });
    void droppedRun.catch(() => undefined);
    await flushMicrotasksUntil(() => mem.activeEvents.size === 1 && scheduler.pendingCount > 0);
    mem.simulateNetworkDrop(1006, 'transient drop');
    await assert.rejects(
      () => droppedRun,
      (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
    );
    await scheduler.advanceBy(100);
    await engine.whenReady();
    assert.equal(engine.status, 'connected');
    assert.equal(mem.activeEvents.size, 0, 'C1: auto-reconnect must destroy orphaned action subscription');

    // 2. Transient destroyEvents failure during normal completion -> disconnect() cleans up orphaned eventId!
    mem.onBeforeWireReply = (frame) => {
      const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
      if (actionAddr === null) return;
      queueMicrotask(() => {
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, actionAddr);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, actionAddr);
      });
    };
    const origDestroy = engine.client.destroyEvents.bind(engine.client);
    let failOnce = true;
    engine.client.destroyEvents = (async (ids, opts) => {
      if (failOnce) {
        failOnce = false;
        throw new ScServerError('RPC_ERROR', 'Simulated transient events.delete failure');
      }
      return origDestroy(ids, opts);
    }) as typeof engine.client.destroyEvents;

    const okRes = await engine.runAction('action_orphan_probe', { timeoutMs: 5_000 });
    assert.equal(okRes.status, 'successfully');
    assert.equal(mem.activeEvents.size, 1, 'subscription still on server after transient destroyEvents failure');
    await engine.disconnect();
    assert.equal(mem.activeEvents.size, 0, 'C1: disconnect() must flush orphaned action eventId to server');
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner M1: transitive 3-hop nrel_inclusion BFS with cycles, strict ConstNode non-link filter, sort-before-slice, and <= 512 cap', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  const nrelInclusion = mem.seedKeynode('nrel_inclusion', ScType.ConstNodeNonRole);

  const linkInclusion = (parent: ScAddr, child: ScAddr) => {
    const arc = mem.seedEdge(ScType.ConstCommonArc, parent, child);
    mem.seedEdge(ScType.ConstPermPosArc, nrelInclusion, arc);
  };

  // Seed invalid targets directly under `action` that MUST be filtered out!
  const decoyLink = mem.seedLink(ScType.ConstNodeLink, 'not_an_action_class', 'string');
  const decoyVar = mem.seedNode(ScType.VarNodeClass);
  const decoyArc = mem.seedEdge(ScType.ConstPermPosArc, kn.action, decoyLink);
  linkInclusion(kn.action, decoyLink);
  linkInclusion(kn.action, decoyVar);
  linkInclusion(kn.action, decoyArc);

  // Seed a 3-hop chain + cycle back to hop1 (`action -> hop1 -> hop2 -> hop3 -> hop1`).
  const hop1 = mem.seedKeynode('action_z_hop1', ScType.ConstNodeClass);
  mem.seedMainIdtf(hop1, 'lang_ru', 'Я-уровень 1');
  const hop2 = mem.seedKeynode('action_m_hop2', ScType.ConstNodeClass);
  mem.seedMainIdtf(hop2, 'lang_ru', 'М-уровень 2');
  const hop3 = mem.seedKeynode('action_a_hop3', ScType.ConstNodeClass);
  mem.seedMainIdtf(hop3, 'lang_ru', 'А-уровень 3');

  linkInclusion(kn.action, hop1);
  linkInclusion(hop1, hop2);
  linkInclusion(hop2, hop3);
  linkInclusion(hop3, hop1); // cycle must terminate cleanly!
  linkInclusion(hop3, kn.action); // cycle to root must not include `action`!

  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler: new FakeScheduler(),
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');

    // Full list: finds all 3 hops, excludes ConstNodeLink/VarNode/Arc/root, sorted alphabetically.
    const all = await engine.listActionClasses();
    assert.deepEqual(
      all.map((c) => c.systemIdtf),
      ['action_a_hop3', 'action_m_hop2', 'action_z_hop1'],
    );
    assert.equal(
      all.some((c) => c.addr === decoyLink || c.addr === decoyVar || c.addr === decoyArc || c.addr === kn.action),
      false,
    );

    // Sort BEFORE slice: limit=1 MUST return the alphabetically first 3-hop class ('А-уровень 3'), NOT the decoy link!
    const top1 = await engine.listActionClasses({ limit: 1 });
    assert.equal(top1.length, 1);
    assert.equal(top1[0]!.systemIdtf, 'action_a_hop3');

    const top2 = await engine.listActionClasses({ limit: 2 });
    assert.deepEqual(
      top2.map((c) => c.systemIdtf),
      ['action_a_hop3', 'action_m_hop2'],
    );

    // Boundary > 512 limit is clamped safely without error.
    const hugeLimit = await engine.listActionClasses({ limit: 10_000 });
    assert.equal(hugeLimit.length, 3);
  } finally {
    await engine.dispose();
  }
});

test('ActionRunner M2, M8, M9, m1, m2, O3 & Rule 4: watchResult, no timeoutMs leak, 1-RTT status priority, single action arc, strict m2 check, warnings & bad options', async () => {
  const mem = new MockScMemory();
  const kn = seedActionKeynodes(mem);
  const actionCls = mem.seedKeynode('action_hardened_check', ScType.ConstNodeClass);
  const resStruct = mem.seedNode(ScType.ConstNodeStructure);
  const resNode = mem.seedKeynode('hardened_result_node', ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, resStruct, resNode);

  // m2 invalid targets: ConstNodeLink, ConstPermPosArc, VarNode
  const badLink = mem.seedKeynode('bad_link_as_action', ScType.ConstNodeLink);
  const badVar = mem.seedNode(ScType.VarNodeClass);
  const badArc = mem.seedEdge(ScType.ConstPermPosArc, kn.action, resNode);

  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: true,
    establishSessionMarker: false,
  });

  try {
    await engine.connect('ws://mock:8090');

    // m2: reject ConstNodeLink (by addr AND by system_idtf), ConstPermPosArc, and VarNode with 0 createElements!
    const createsBeforeM2 = mem.rpcCounts.createElements;
    for (const badTarget of [badLink, 'bad_link_as_action', badArc, badVar] as const) {
      await assert.rejects(
        () => engine.runAction(badTarget),
        (err: unknown) =>
          err instanceof ScServerError &&
          err.code === 'VALIDATION_ERROR' &&
          /constant non-link sc-node/.test(err.message),
      );
    }
    assert.equal(
      mem.rpcCounts.createElements,
      createsBeforeM2,
      'm2: invalid actionClass must perform 0 createElements',
    );

    // m1: running `action` itself must NOT create duplicate ConstPermPosArc from `action` to `actionAddr`.
    // O3: simultaneous `successfully` + `with_error` must resolve to `'with_error'` in strictly 1 searchByTemplate RTT!
    let statusSearchCalls = 0;
    mem.onBeforeWireReply = (frame) => {
      const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
      if (actionAddr === null) return;
      queueMicrotask(() => {
        const relArc = mem.seedEdge(ScType.ConstCommonArc, actionAddr, resStruct);
        mem.seedEdge(ScType.ConstPermPosArc, kn.nrelResult, relArc);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, actionAddr);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedWithError, actionAddr);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, actionAddr);
      });
    };

    // Spy on reconcileWatches options (M2) and service RPC options (M9).
    const seenRecOpts: Array<unknown> = [];
    const origReconcile = engine.reconcileWatches.bind(engine);
    engine.reconcileWatches = (async (opts) => {
      seenRecOpts.push(opts);
      return origReconcile(opts);
    }) as typeof engine.reconcileWatches;

    const seenCreateOpts: Array<unknown> = [];
    const origCreate = engine.client.createElements.bind(engine.client);
    engine.client.createElements = (async (items, opts) => {
      seenCreateOpts.push(opts);
      return origCreate(items, opts);
    }) as typeof engine.client.createElements;

    const origSearch = engine.client.searchByTemplate.bind(engine.client);
    engine.client.searchByTemplate = (async (tpl, params, opts) => {
      if (
        tpl.kind === 'triples' &&
        tpl.triples.length === 1 &&
        tpl.triples[0]![0].type === 'type' &&
        tpl.triples[0]![0].alias === '_status'
      ) {
        statusSearchCalls++;
      }
      return origSearch(tpl, params, opts);
    }) as typeof engine.client.searchByTemplate;

    // Run `action` with watchResult: false (M2) and tiny timeoutMs: 25 (M9).
    const subsBefore = mem.activeEvents.size;
    const m1Res = await engine.runAction('action', { timeoutMs: 25, watchResult: false });
    assert.equal(m1Res.status, 'with_error', 'O3: with_error must take priority over successfully');
    assert.equal(statusSearchCalls, 1, 'O3: readCompletionStatus must take strictly 1 searchByTemplate RTT');
    assert.equal(seenRecOpts.length, 0, 'M2: watchResult:false must NOT call reconcileWatches for off-canvas result');
    assert.equal(mem.activeEvents.size, subsBefore, 'M2: watchResult:false must leave 0 new off-canvas subscriptions');
    assert.ok(
      seenCreateOpts.every((o) => o === undefined),
      `M9: service createElements RPC must NOT receive short action timeoutMs, got ${JSON.stringify(seenCreateOpts)}`,
    );

    const arcsFromAction = await mem.searchByTemplate({
      kind: 'triples',
      triples: [
        [
          { type: 'addr', value: kn.action },
          { type: 'type', value: ScType.VarPermPosArc, alias: '_a' },
          { type: 'addr', value: m1Res.actionAddr },
        ],
      ],
    });
    assert.equal(arcsFromAction.length, 1, 'm1: runAction("action") must create strictly 1 membership arc from action');

    // M2: with watchResult: true (default), reconcileWatches MUST NOT receive options.timeoutMs!
    const m2Res = await engine.runAction(actionCls, { timeoutMs: 4321 });
    assert.equal(m2Res.status, 'with_error');
    assert.equal(seenRecOpts.length, 1);
    assert.equal(seenRecOpts[0], undefined, 'M2: executeGuardedAction must NOT forward timeoutMs to reconcileWatches');

    // Rule 4: pullActionResult failure captured in result.warnings without throwing!
    const origPullStruct = engine.puller.pullStructure.bind(engine.puller);
    engine.puller.pullStructure = (async () => {
      throw new ScServerError('RPC_ERROR', 'Simulated pullStructure failure');
    }) as typeof engine.puller.pullStructure;
    const warnRes = await engine.runAction(actionCls, { timeoutMs: 5_000, watchResult: false });
    assert.equal(warnRes.warnings.length, 1);
    assert.match(warnRes.warnings[0]!, /Simulated pullStructure failure/);
    assert.equal(warnRes.resultPull, undefined);
    engine.puller.pullStructure = origPullStruct;

    // Rule 4: invalid eventId (-1) returned by createEvents rejects with PROTOCOL_ERROR.
    const origCreateEvents = engine.client.createEvents.bind(engine.client);
    engine.client.createEvents = (async () => [-1]) as typeof engine.client.createEvents;
    await assert.rejects(
      () => engine.runAction(actionCls),
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'PROTOCOL_ERROR' && /valid ScEvent/.test(err.message),
    );
    engine.client.createEvents = origCreateEvents;

    // M8: if transport status drops while createEvents is resolving, skip starting timer AND skip action_initiated!
    let statusCb: ((s: 'connected' | 'disconnected' | 'reconnecting' | 'error' | 'connecting') => void) | null = null;
    const m8Creates: ScAddr[] = [];
    const customRunner = new ActionRunner(
      {
        ...engine.client,
        checkElements: (addrs) => engine.client.checkElements(addrs),
        searchByTemplate: (t, p, o) => engine.client.searchByTemplate(t, p, o),
        getLinkContentsSettled: (a, o) => engine.client.getLinkContentsSettled(a, o),
        searchLinksByContents: (v, o) => engine.client.searchLinksByContents(v, o),
        searchLinksByContentSubstrings: (v, o) => engine.client.searchLinksByContentSubstrings(v, o),
        createElements: async (items) => {
          const addrs = await origCreate(items);
          m8Creates.push(...addrs);
          return addrs;
        },
        createEvents: async (specs) => {
          const ids = await origCreateEvents(specs);
          // Transport drops right as createEvents resolves (BEFORE action_initiated!).
          statusCb?.('reconnecting');
          return ids;
        },
        destroyEvents: (ids) => engine.client.destroyEvents(ids),
        subscribeEvent: (l) => engine.client.subscribeEvent(l),
      },
      engine.keynodes,
      engine.puller,
      {
        scheduler,
        subscribeStatus: (l) => {
          statusCb = l;
          return () => {
            statusCb = null;
          };
        },
        // Rule 4: invalid constructor options (NaN / -1 / 0) gracefully normalize!
        defaultTimeoutMs: Number.NaN,
        concurrency: 0,
      },
    );
    const delaysBeforeM8 = scheduler.recordedDelays.length;
    const createsBeforeM8 = m8Creates.length;
    await assert.rejects(
      () => customRunner.runAction(actionCls, { timeoutMs: 5_432 }),
      (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
    );
    assert.equal(
      scheduler.recordedDelays.slice(delaysBeforeM8).includes(5_432),
      false,
      'M8: must NOT start action timeout timer if already settled before action_initiated',
    );
    // Only the initial actionNode + 2 arcs (3 items) were created; action_initiated arc was NOT created!
    assert.equal(m8Creates.length - createsBeforeM8, 3, 'M8: must NOT emit action_initiated when already settled');
  } finally {
    await engine.dispose();
  }
});

test('OstisSyncEngine C6 & C8 + MockScMemory SCs template parity (Rule 3): unwatchAllExtra, pauseWorkspaceWatch, error-reconnect reset, and 4 live 0.10.2 SCs template rules', async () => {
  const mem = new MockScMemory();
  const ws = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const extraStruct = mem.seedKeynode('extra_struct_c8', ScType.ConstNodeStructure);
  const cNode = mem.seedKeynode('const_node_t', ScType.ConstNode);
  const cClass = mem.seedKeynode('const_class_t', ScType.ConstNodeClass);
  const cStruct = mem.seedKeynode('const_struct_t', ScType.ConstNodeStructure);
  const cLink = mem.seedLink(ScType.ConstNodeLink, 'const_link_t', 'string');
  const vNode = mem.seedNode(ScType.VarNode);
  const vLink = mem.seedNode(ScType.VarNodeLink);
  const arcMember = mem.seedEdge(ScType.ConstPermPosArc, cNode, cClass);
  for (const member of [cNode, cClass, cStruct, cLink, vNode, vLink, arcMember]) {
    mem.seedEdge(ScType.ConstPermPosArc, ws, member);
  }

  // Rule 3: Verify all 4 MockScMemory.compileSimpleScsTemplate live 0.10.2 parity rules!
  // 1) Untyped `_el` compiles to VarNode -> matches ONLY the 4 const node subtypes (Node, Class, Struct, Link).
  const scsMatches = await mem.searchByTemplate({ kind: 'scs', scs: 'ostis_studio_workspace _-> _el;;' });
  const matchedAddrs = new Set(scsMatches.map((m) => m.addrs[m.aliases['_el']!]!));
  assert.deepEqual(
    matchedAddrs,
    new Set([cNode, cClass, cStruct, cLink]),
    'MockScMemory _el must match ONLY ConstNode/ConstNodeClass/ConstNodeStructure/ConstNodeLink',
  );
  assert.equal(matchedAddrs.has(vNode), false);
  assert.equal(matchedAddrs.has(vLink), false);
  assert.equal(matchedAddrs.has(arcMember), false);

  // 2) Missing trailing `;;` -> RPC_ERROR (ParseError).
  await assert.rejects(
    () => mem.searchByTemplate({ kind: 'scs', scs: 'ostis_studio_workspace _-> _el' }),
    (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /;;/.test(err.message),
  );
  // 3) Unknown constant system_idtf -> RPC_ERROR (InvalidState) without creating any node!
  const sizeBeforeUnknown = mem.size;
  await assert.rejects(
    () => mem.searchByTemplate({ kind: 'scs', scs: 'nonexistent_const_xyz _-> _el;;' }),
    (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /InvalidState/.test(err.message),
  );
  assert.equal(mem.size, sizeBeforeUnknown, 'unknown constant in SCs template must NOT create a node');
  // 4) Single `:` attribute separator -> RPC_ERROR (InvalidState).
  await assert.rejects(
    () => mem.searchByTemplate({ kind: 'scs', scs: 'const_node_t _=> nrel_inclusion: _sub;;' }),
    (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /::/.test(err.message),
  );

  // Headless C8 & C6 verification on OstisSyncEngine.
  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    scheduler,
    autoWatch: true,
    establishSessionMarker: false,
    transportOptions: { autoReconnect: false },
  });
  const deltas: number[] = [];
  const resets: string[] = [];
  engine.subscribeDelta((d) => deltas.push(d.created.length + d.updated.length + d.deletedIds.length));
  engine.subscribeSessionReset((e) => resets.push(e.reason));

  try {
    await engine.connect('ws://mock:8090');
    await engine.pullStructure(extraStruct);
    assert.equal(engine.isWorkspaceWatchPaused, false);

    // C8: trackProjection with clearExtraWatchedStructures + pauseWorkspaceWatch silences both extraStruct and ws!
    await engine.trackProjection(
      { elements: new Map(), canonicalIdByElementId: new Map(), busOwnerByBusId: new Map() },
      { clearExtraWatchedStructures: true, pauseWorkspaceWatch: true },
    );
    assert.equal(engine.isWorkspaceWatchPaused, true);
    assert.equal(
      mem.activeEvents.size,
      0,
      'C8: paused workspace + cleared extra structures must leave 0 subscriptions',
    );

    const strayA = mem.seedKeynode('stray_extra_c8', ScType.ConstNode);
    const strayB = mem.seedKeynode('stray_ws_c8', ScType.ConstNode);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, extraStruct, strayA);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, ws, strayB);
    await scheduler.advanceBy(200);
    await engine.flushPendingEvents();
    assert.equal(deltas.length, 0, 'C8: no deltas from old extraStruct or paused workspace');

    // Explicit pullStructure(workspace) resumes workspace watching!
    await engine.pullStructure('ostis_studio_workspace');
    assert.equal(engine.isWorkspaceWatchPaused, false);
    assert.ok(mem.activeEvents.size > 0);

    // C6: terminal `'error'` drop followed by manual connect(sameUrl) emits sessionReset!
    mem.simulateNetworkDrop(1006, 'fatal drop');
    await flushMicrotasksUntil(() => engine.status === 'error');
    await engine.connect('ws://mock:8090');
    assert.deepEqual(resets, ['server_restarted'], 'C6: reconnect after terminal error must emit sessionReset');

    // C8 pending-batch race: queued workspace/extra-structure events during 120ms debounce MUST NOT leak after pause/clear!
    await engine.pullStructure(extraStruct);
    const deltasBeforeQueuedRace = deltas.length;
    const queuedWs = mem.seedKeynode('queued_ws_c8', ScType.ConstNode);
    const queuedExtra = mem.seedKeynode('queued_extra_c8', ScType.ConstNode);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, ws, queuedWs);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, extraStruct, queuedExtra);
    // Immediately switch to isolated local doc BEFORE the 120ms micro-batch debounce timer fires!
    await engine.trackProjection(
      { elements: new Map(), canonicalIdByElementId: new Map(), busOwnerByBusId: new Map() },
      { clearExtraWatchedStructures: true, pauseWorkspaceWatch: true },
    );
    await scheduler.advanceBy(300);
    await engine.flushPendingEvents();
    assert.equal(
      deltas.length,
      deltasBeforeQueuedRace,
      'C8 race: queued pre-switch workspace/extra events must NOT leak after pause/clear',
    );
  } finally {
    await engine.dispose();
  }
});

test('Red-Team follow-up: C1 aborted connect never contaminates serverB, destroyEvents=false reports orphan, and autoWatch=false unwatch during reconnecting stays unwatched', async () => {
  // 1. C1 cross-server isolation: aborted connect(serverA) must NOT leak serverA orphan eventId into serverB!
  const memA = new MockScMemory();
  seedActionKeynodes(memA);
  memA.seedKeynode('action_iso', ScType.ConstNodeClass);
  const memB = new MockScMemory();
  seedActionKeynodes(memB);
  const targetB = memB.seedKeynode('target_b_sub', ScType.ConstNode);

  let holdServerAConnect = false;
  const scheduler = new FakeScheduler();
  const engine = new OstisSyncEngine({
    webSocketFactory: (url) => {
      if (url.includes('server-a')) {
        const ws = memA.createWebSocketFactory()(url);
        if (holdServerAConnect) {
          // Delay serverA socket open so serverB connect aborts it mid-flight.
          const origSend = ws.send.bind(ws);
          ws.send = (data) => {
            void data;
            void origSend;
          };
        }
        return ws;
      }
      return memB.createWebSocketFactory()(url);
    },
    scheduler,
    autoWatch: false,
    establishSessionMarker: false,
    transportOptions: { autoReconnect: false },
  });

  // Also seed a separate live subscription (eventId=0) on serverB via another client!
  const observerB = new OstisSyncEngine({
    webSocketFactory: memB.createWebSocketFactory(),
    scheduler: new FakeScheduler(),
    autoWatch: false,
    establishSessionMarker: false,
  });

  try {
    await observerB.connect('ws://server-b:8090');
    const [foreignSubId] = await observerB.client.createEvents([
      { type: SC_EVENT_TYPE.BeforeEraseElement, addr: targetB },
    ]);
    assert.equal(foreignSubId, 0);

    // Connect engine to serverA, start an action (allocates eventId=0 on serverA), then crash serverA!
    await engine.connect('ws://server-a:8090');
    const runA = engine.runAction('action_iso', { timeoutMs: 10_000 });
    void runA.catch(() => undefined);
    await flushMicrotasksUntil(() => memA.activeEvents.size === 1 && scheduler.pendingCount > 0);
    memA.simulateNetworkDrop(1006, 'serverA crash');
    await assert.rejects(
      () => runA,
      (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
    );
    assert.equal(engine.status, 'error');

    // Start reconnecting to serverA (takes serverA's orphan eventId=0), then abort by switching to serverB!
    holdServerAConnect = true;
    const abortedA = engine.connect('ws://server-a:8090');
    void abortedA.catch(() => undefined);
    await flushMicrotasksUntil(() => engine.status === 'connecting');
    await engine.connect('ws://server-b:8090');
    await assert.rejects(
      () => abortedA,
      (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
    );
    // Disconnect from serverB: must NOT send events.delete([0]) and destroy observerB's live subscription 0!
    await engine.disconnect();
    assert.equal(
      memB.activeEvents.has(foreignSubId!),
      true,
      'C1: aborted serverA connect must NEVER restore serverA orphan IDs into serverB session',
    );

    // 2. destroyEvents returning `false` must still report orphaned eventId via onOrphanedEventId!
    const reportedOrphans: number[] = [];
    const customRunner = new ActionRunner(
      {
        ...observerB.client,
        checkElements: (a) => observerB.client.checkElements(a),
        searchByTemplate: (t, p, o) => observerB.client.searchByTemplate(t, p, o),
        getLinkContentsSettled: (a, o) => observerB.client.getLinkContentsSettled(a, o),
        searchLinksByContents: (v, o) => observerB.client.searchLinksByContents(v, o),
        searchLinksByContentSubstrings: (v, o) => observerB.client.searchLinksByContentSubstrings(v, o),
        createElements: (items, o) => observerB.client.createElements(items, o),
        createEvents: (specs, o) => observerB.client.createEvents(specs, o),
        destroyEvents: async () => false,
        subscribeEvent: (l) => observerB.client.subscribeEvent(l),
      },
      observerB.keynodes,
      observerB.puller,
      {
        scheduler,
        onOrphanedEventId: (id) => reportedOrphans.push(id),
      },
    );
    const clsB = memB.seedKeynode('action_false_destroy', ScType.ConstNodeClass);
    const knB = seedActionKeynodes(memB);
    memB.onBeforeWireReply = (frame) => {
      const actAddr = isInitiateFrame(frame, knB.actionInitiated);
      if (actAddr === null) return;
      queueMicrotask(() => {
        memB.emitExternalCreateEdge(ScType.ConstPermPosArc, knB.actionFinishedSuccessfully, actAddr);
        memB.emitExternalCreateEdge(ScType.ConstPermPosArc, knB.actionFinished, actAddr);
      });
    };
    const resFalse = await customRunner.runAction(clsB);
    assert.equal(resFalse.status, 'successfully');
    assert.equal(reportedOrphans.length, 1, 'destroyEvents() returning false must report orphaned eventId');

    // 3. autoWatch=false: unwatchAllExtraStructures() while reconnecting must NOT resurrect structure on reconnect!
    const memC = new MockScMemory();
    const extraC = memC.seedKeynode('extra_c_unwatch', ScType.ConstNodeStructure);
    const schedC = new FakeScheduler();
    const engineC = new OstisSyncEngine({
      webSocketFactory: memC.createWebSocketFactory(),
      scheduler: schedC,
      autoWatch: false,
      establishSessionMarker: false,
      transportOptions: { autoReconnect: true, reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 50 },
    });
    try {
      await engineC.connect('ws://server-c:8090');
      await engineC.watchStructure(extraC);
      assert.equal(memC.activeEvents.size, 3);
      memC.simulateNetworkDrop(1006, 'brief drop');
      await flushMicrotasksUntil(() => engineC.status === 'reconnecting');
      await engineC.unwatchAllExtraStructures();
      await schedC.advanceBy(100);
      await engineC.whenReady();
      assert.equal(engineC.status, 'connected');
      assert.equal(
        memC.activeEvents.size,
        0,
        'autoWatch=false: structure unwatched during reconnecting must NOT be resurrected on reconnect',
      );
    } finally {
      await engineC.dispose();
    }
  } finally {
    await engine.dispose();
    await observerB.dispose();
  }
});
