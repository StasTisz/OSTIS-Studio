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
import { OstisSyncEngine, ScServerError, type ActionRunner, type ActionRunStatus } from '../src/ostis/index.ts';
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

    // 2. Boundary timeoutMs > MAX_TIMER_DELAY_MS is clamped rather than overflowing 32-bit setTimeout.
    mem.onBeforeWireReply = (frame) => {
      const actionAddr = isInitiateFrame(frame, kn.actionInitiated);
      if (actionAddr === null) return;
      queueMicrotask(() => {
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinishedSuccessfully, actionAddr);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kn.actionFinished, actionAddr);
      });
    };
    const hugeTimeoutRes = await engine.runAction('action_stalled', { timeoutMs: MAX_TIMER_DELAY_MS + 500_000 });
    assert.equal(hugeTimeoutRes.status, 'successfully');
    assert.equal(mem.activeEvents.size, 0);
    assert.equal(scheduler.pendingCount, 0);

    // 3. Transport drop mid-action fails immediately with TRANSPORT_CLOSED instead of hanging.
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
