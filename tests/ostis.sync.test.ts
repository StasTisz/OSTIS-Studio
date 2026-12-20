/*
 * Comprehensive Phase 2.3 test suite for `EchoSuppressor`, `EventBridge`, `OstisSyncEngine`,
 * and end-to-end integration with `EditorController` + `computeIncrementalLayout` (`pinnedIds`).
 * Runs deterministically over `FakeScheduler` + `MockScMemory` wire server with zero wall-clock flakes.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApplyLayoutCommand, captureLayoutState } from '../src/core/commands.ts';
import { createContour, createDocument, createNode, createPair, validateDocument } from '../src/core/document.ts';
import {
  computeSemanticDelta,
  projectDocumentSemantics,
  type ScAddr,
  type ScConnectionStatus,
  type ScMemoryDelta,
} from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/scType.ts';
import { EditorController } from '../src/input/controller.ts';
import {
  EchoSuppressor,
  OstisSyncEngine,
  SC_EVENT_TYPE,
  ScServerError,
  type ObservedScEvent,
  type ScSessionResetEvent,
} from '../src/ostis/index.ts';
import { computeIncrementalLayout } from '../src/rendering/layout/incremental.ts';
import { MockScMemory } from './helpers/mockScMemory.ts';
import { FakeScheduler, flushMicrotasks } from './helpers/mockScSocket.ts';

async function advanceAndSettle(
  scheduler: FakeScheduler,
  ms: number,
  ...engines: readonly OstisSyncEngine[]
): Promise<void> {
  await scheduler.advanceBy(ms);
  await flushMicrotasks(24);
  for (const engine of engines) {
    await engine.eventBridge.waitForIdle();
  }
  await flushMicrotasks(16);
}

function makeEvent(
  eventType: ObservedScEvent['eventType'],
  subscribedAddr: ScAddr,
  connectorAddr: ScAddr,
  otherAddr: ScAddr,
  eventId = 0,
): ObservedScEvent {
  return { eventId, eventType, subscribedAddr, connectorAddr, otherAddr };
}

function createHarness(options?: {
  readonly mem?: MockScMemory;
  readonly scheduler?: FakeScheduler;
  readonly workspaceIdtf?: string;
  readonly eventBatchDelayMs?: number;
  readonly eventMaxBatchWaitMs?: number;
  readonly echoTtlMs?: number;
  readonly autoWatch?: boolean;
}) {
  const mem = options?.mem ?? new MockScMemory();
  const scheduler = options?.scheduler ?? new FakeScheduler();
  const errors: ScServerError[] = [];
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory(),
    workspaceIdtf: options?.workspaceIdtf ?? 'ostis_studio_workspace',
    scheduler,
    echoTtlMs: options?.echoTtlMs ?? 5_000,
    eventBatchDelayMs: options?.eventBatchDelayMs ?? 120,
    eventMaxBatchWaitMs: options?.eventMaxBatchWaitMs ?? 600,
    autoWatch: options?.autoWatch ?? true,
    transportOptions: {
      reconnectBaseDelayMs: 200,
      reconnectMaxDelayMs: 800,
      reconnectJitterRatio: 0,
      handshakeTimeoutMs: 500,
      requestTimeoutMs: 2_000,
    },
    onProtocolError: (err) => errors.push(err),
  });
  return { mem, scheduler, engine, errors };
}

test('EchoSuppressor: nested staging, exact count decrement, TTL boundary, ScAddr recycling, and FIFO caps', async () => {
  const scheduler = new FakeScheduler();
  const echo = new EchoSuppressor({
    ttlMs: 1_000,
    maxSignatures: 8,
    maxStagedEvents: 6,
    scheduler,
  });

  // 1. Nested mutation scopes + idempotent endMutation
  const t1 = echo.beginMutation();
  const t2 = echo.beginMutation();
  assert.equal(echo.inFlightMutations, 2);

  const ownArcEvt = makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, 10, 20, 30);
  const agentArcEvt = makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, 10, 21, 31);
  assert.deepEqual(echo.processIncoming(ownArcEvt), []);
  assert.deepEqual(echo.processIncoming(agentArcEvt), []);
  assert.equal(echo.getStats().stagedCount, 2);

  echo.registerCreatedConnectors([
    { connectorAddr: 20, srcAddr: 10, trgAddr: 30, scType: ScType.ConstPermPosArc.value },
  ]);

  // Closing first nested token must keep events staged
  assert.deepEqual(echo.endMutation(t1), []);
  assert.equal(echo.inFlightMutations, 1);
  // Idempotent double release of t1 must not decrement below 1
  assert.deepEqual(echo.endMutation(t1), []);
  assert.equal(echo.inFlightMutations, 1);

  // Closing last token drains FIFO: own echo suppressed, agent event delivered!
  const released = echo.endMutation(t2);
  assert.equal(echo.inFlightMutations, 0);
  assert.equal(released.length, 1);
  assert.equal(released[0]!.connectorAddr, 21);
  assert.equal(released[0]!.otherAddr, 31);

  // 2. Exact count decrement: second identical BeforeChangeLinkContent from an agent is NOT swallowed!
  echo.registerUpdatedLinkAddrs([77]);
  const linkEvt = makeEvent(SC_EVENT_TYPE.BeforeChangeLinkContent, 77, 0, 0);
  assert.deepEqual(echo.processIncoming(linkEvt), [], 'First link echo must be suppressed');
  assert.equal(echo.processIncoming(linkEvt).length, 1, 'Second external link edit must NOT be swallowed');

  // 3. TTL boundary: exact at ttlMs still suppressed, at ttlMs + 1 expired!
  echo.registerUpdatedLinkAddrs([88, 89]);
  await scheduler.advanceBy(1_000);
  assert.deepEqual(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeChangeLinkContent, 88, 0, 0)), []);
  await scheduler.advanceBy(1);
  assert.equal(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeChangeLinkContent, 89, 0, 0)).length, 1);

  // 4. ScAddr recycling safety: genuine external AfterGenerate* clears stale erase expectation for recycled addr 42!
  echo.registerDeletedAddrs([42]);
  assert.deepEqual(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseOutgoingArc, 10, 99, 42)), []);
  // External agent recycles addr 42 in a brand-new arc
  assert.equal(echo.processIncoming(makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, 10, 100, 42)).length, 1);
  // Later external agent erases recycled addr 42 -> must NOT be swallowed!
  assert.equal(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseOutgoingArc, 10, 100, 42)).length, 1);

  // 5. Boundary cap: maxSignatures = 8 crossed with 12 entries -> size never exceeds 8
  echo.reset();
  echo.registerUpdatedLinkAddrs([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(echo.getStats().exactSignatureCount, 8);
  // Oldest (1..4) evicted, newest (5..12) retained
  assert.equal(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeChangeLinkContent, 1, 0, 0)).length, 1);
  assert.deepEqual(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeChangeLinkContent, 12, 0, 0)), []);

  // 6. Boundary cap: maxStagedEvents = 6 crossed with 10 events -> drops oldest 4, keeps newest 6
  const t3 = echo.beginMutation();
  for (let i = 1; i <= 10; i++) {
    echo.processIncoming(makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, 10, 500 + i, 600 + i));
  }
  assert.equal(echo.getStats().stagedCount, 6);
  assert.equal(echo.getStats().droppedStagedOverflow, 4);
  const drained = echo.endMutation(t3);
  assert.deepEqual(
    drained.map((e) => e.connectorAddr),
    [505, 506, 507, 508, 509, 510],
  );
});

test('OstisSyncEngine suppresses own echoes in BOTH before-response and after-response timing modes', async () => {
  for (const mode of ['before-response', 'after-response'] as const) {
    const { mem, scheduler, engine, errors } = createHarness();
    mem.eventDeliveryMode = mode;
    const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

    const deltas: ScMemoryDelta[] = [];
    engine.subscribeDelta((d) => deltas.push(d));

    await engine.connect('ws://127.0.0.1:8090');
    assert.equal(engine.status, 'connected');
    assert.equal(engine.workspaceAddr, wsAddr);
    assert.ok(engine.eventBridge.activeSubscriptionCount > 0, `mode=${mode}: workspace must be watched`);
    assert.ok(
      engine.eventBridge.getActiveEventIds().includes(0),
      `mode=${mode}: first server subscription eventId === 0 must be tracked`,
    );

    // 1. Push nodes, directed arc, undirected CommonEdge, link, and Cyrillic mainIdtf
    const doc = createDocument();
    const n1 = createNode(doc, {
      scType: ScType.ConstNodeClass.value,
      systemIdtf: 'concept_sync_a',
      mainIdtfs: { lang_ru: 'Узел А' },
    });
    const n2 = createNode(doc, {
      scType: ScType.ConstNode.value,
      systemIdtf: 'concept_sync_b',
    });
    const link = createNode(doc, {
      scType: ScType.ConstNodeLink.value,
      content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v1' },
    });
    const p1 = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: n2.id });
    const p2 = createPair(doc, { scType: ScType.ConstCommonEdge.value, beginId: n2.id, endId: link.id });

    const proj1 = projectDocumentSemantics(doc);
    const report1 = await engine.pushProjection(proj1);
    assert.equal(report1.assignedAddrs.size, 5);

    await advanceAndSettle(scheduler, 500, engine);
    assert.equal(deltas.length, 0, `mode=${mode}: pushProjection must produce 0 echo deltas`);
    assert.ok(
      engine.echoSuppressor.getStats().suppressedTotal > 0,
      `mode=${mode}: EchoSuppressor must actively absorb own echoes`,
    );

    // 2. Update link content & delete one element via incremental applyDelta
    n1.scAddr = report1.assignedAddrs.get(n1.id);
    n2.scAddr = report1.assignedAddrs.get(n2.id);
    link.scAddr = report1.assignedAddrs.get(link.id);
    p1.scAddr = report1.assignedAddrs.get(p1.id);
    p2.scAddr = report1.assignedAddrs.get(p2.id);
    link.content = { ...link.content, data: 'v2' };
    doc.elements.delete(p1.id);

    const proj2 = projectDocumentSemantics(doc);
    const deltaOut = computeSemanticDelta(proj1, proj2, { ignoreScAddr: true });
    await engine.applyDelta(deltaOut, { projection: proj2 });

    await advanceAndSettle(scheduler, 500, engine);
    assert.equal(deltas.length, 0, `mode=${mode}: incremental update/delete must produce 0 echo deltas`);
    assert.equal(errors.length, 0);

    await engine.dispose();
    assert.equal(mem.activeEvents.size, 0, `mode=${mode}: 0 leaked subscriptions after dispose`);
    assert.equal(scheduler.pendingCount, 0, `mode=${mode}: 0 leaked timers after dispose`);
  }
});

test('Parallel external sc-agent event arriving MID-PUSH is staged and delivered while own echo is suppressed', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  mem.eventDeliveryMode = 'before-response';
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  let agentNodeAddr = 0;
  let injectedOnce = false;
  mem.onBeforeWireReply = (frame) => {
    if (!injectedOnce && frame.type === 'create_elements') {
      injectedOnce = true;
      // Inject external agent mutation WHILE Client's create_elements RPC is in-flight!
      agentNodeAddr = mem.seedKeynode('agent_inferred_concept', ScType.ConstNodeClass);
      mem.seedMainIdtf(agentNodeAddr, 'lang_ru', 'Выведенное понятие');
      mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, agentNodeAddr);
    }
  };

  const doc = createDocument();
  const localN1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'user_drawn_node' });
  const report = await engine.pushProjection(projectDocumentSemantics(doc));
  assert.ok(injectedOnce, 'Test hook must have fired during create_elements');
  assert.ok((report.assignedAddrs.get(localN1.id) ?? 0) > 0);

  await advanceAndSettle(scheduler, 200, engine);

  // Only the external agent's node must arrive — NOT user_drawn_node!
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.created.length, 1);
  const arrived = deltas[0]!.created[0]!;
  assert.equal(arrived.scAddr, agentNodeAddr);
  assert.equal(arrived.systemIdtf, 'agent_inferred_concept');
  assert.equal(arrived.mainIdtfs['lang_ru'], 'Выведенное понятие');
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Two live OstisSyncEngine clients sync contours, links, and folded mainIdtfs bidirectionally without echo loops', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const a = createHarness({ mem, scheduler });
  const b = createHarness({ mem, scheduler });

  const docA = createDocument();
  const ctrlA = new EditorController(docA);
  const ctrlB = new EditorController(createDocument());

  const deltasA: ScMemoryDelta[] = [];
  const deltasB: ScMemoryDelta[] = [];
  a.engine.subscribeDelta((d) => {
    deltasA.push(d);
    const applied = ctrlA.applyExternalDelta(d, { recordInHistory: false });
    assert.deepEqual(
      applied.warnings,
      [],
      `Client A unexpected applyExternalDelta warnings: ${applied.warnings.join('; ')}`,
    );
  });
  b.engine.subscribeDelta((d) => {
    deltasB.push(d);
    const applied = ctrlB.applyExternalDelta(d, { recordInHistory: false });
    assert.deepEqual(
      applied.warnings,
      [],
      `Client B unexpected applyExternalDelta warnings: ${applied.warnings.join('; ')}`,
    );
  });

  await a.engine.connect('ws://127.0.0.1:8090');
  await b.engine.connect('ws://127.0.0.1:8090');

  // 1. Client A pushes a contour with a node inside, a link, a pair n1 -> l1, and Cyrillic mainIdtfs
  const c1 = createContour(docA, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
      { x: 0, y: 200 },
    ],
    systemIdtf: 'struct_shared',
    mainIdtfs: { lang_ru: 'Общая структура' },
  });
  const n1 = createNode(docA, {
    parentId: c1.id,
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_shared',
    mainIdtfs: { lang_ru: 'Понятие' },
  });
  const l1 = createNode(docA, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'hello' },
  });
  const p1 = createPair(docA, { scType: ScType.ConstTempPosArc.value, beginId: n1.id, endId: l1.id });

  const reportA = await a.engine.pushProjection(projectDocumentSemantics(docA));
  ctrlA.bindScAddrs(reportA.assignedAddrs);
  const c1Addr = reportA.assignedAddrs.get(c1.id)!;
  const n1Addr = reportA.assignedAddrs.get(n1.id)!;
  const l1Addr = reportA.assignedAddrs.get(l1.id)!;
  const p1Addr = reportA.assignedAddrs.get(p1.id)!;
  assert.ok(c1Addr > 0 && n1Addr > 0 && l1Addr > 0 && p1Addr > 0);

  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  // Full semantic check on Client B (Anti-Fake Rule 6 + C1!): 0 echo on A, full 4-element graph on B!
  assert.equal(deltasA.length, 0);
  const docB = ctrlB.getDocument();
  assert.deepEqual(validateDocument(docB), [], 'Client B document must be structurally valid');
  const projB = projectDocumentSemantics(docB);
  assert.equal(projB.elements.size, 4, 'Client B must receive contour c1, child n1, link l1, and pair p1');
  const bC1 = [...projB.elements.values()].find((el) => el.scAddr === c1Addr)!;
  const bN1 = [...projB.elements.values()].find((el) => el.scAddr === n1Addr)!;
  const bL1 = [...projB.elements.values()].find((el) => el.scAddr === l1Addr)!;
  const bP1 = [...projB.elements.values()].find((el) => el.scAddr === p1Addr)!;
  assert.ok(bC1 !== undefined && bC1.kind === 'contour' && bC1.systemIdtf === 'struct_shared');
  assert.equal(bC1.mainIdtfs['lang_ru'], 'Общая структура');
  assert.ok(bN1 !== undefined && bN1.kind === 'node' && bN1.parentId === bC1.id);
  assert.deepEqual(bN1.memberContourIds, [bC1.id]);
  assert.equal(bN1.mainIdtfs['lang_ru'], 'Понятие');
  assert.ok(bL1 !== undefined && bL1.kind === 'node' && bL1.content?.data === 'hello');
  assert.ok(bP1 !== undefined && bP1.kind === 'pair' && bP1.beginId === bN1.id && bP1.endId === bL1.id);

  // 2. External agent edits folded mainIdtf link of contour `c1` -> BOTH A and B update label WITHOUT degrading contour!
  const mainRec = a.engine.ledger.getMainIdtfRecord(c1.id, 'lang_ru');
  assert.ok(mainRec !== undefined && mainRec.linkAddr > 0, 'Contour mainIdtf link must be in ledger');
  mem.emitExternalSetLinkContent(mainRec.linkAddr, 'Обновлённая структура', 'string');
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  assert.equal(deltasA.length, 1);
  const updatedContour = deltasA[0]!.updated.find((el) => el.id === c1.id);
  assert.ok(updatedContour !== undefined && updatedContour.kind === 'contour');
  assert.equal(updatedContour.mainIdtfs['lang_ru'], 'Обновлённая структура');
  assert.equal(docB.elements.get(bC1.id)?.kind, 'contour');
  assert.equal(docB.elements.get(bC1.id)?.mainIdtfs['lang_ru'], 'Обновлённая структура');

  // 3. External agent adds a new node directly inside contour `c1` -> lands with parentId === c1.id on BOTH A and B!
  const insideAddr = mem.seedKeynode('concept_inside_contour', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, c1Addr, insideAddr);
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  assert.equal(deltasA.length, 2);
  const addedInsideA = deltasA[1]!.created.find((el) => el.scAddr === insideAddr);
  assert.ok(addedInsideA !== undefined && addedInsideA.parentId === c1.id);
  assert.deepEqual(addedInsideA.memberContourIds, [c1.id]);
  const bInside = [...projectDocumentSemantics(docB).elements.values()].find((el) => el.scAddr === insideAddr);
  assert.ok(bInside !== undefined && bInside.parentId === bC1.id, 'Client B must watch c1 and receive new children');

  // 4. Bidirectional B -> A: Client B adds a new node inside c1 and updates link l1 -> Client A receives with 0 echo on B!
  const prevProjB = projectDocumentSemantics(docB);
  const deltasBCountBefore = deltasB.length;
  const nFromB = createNode(docB, {
    parentId: bC1.id,
    scType: ScType.ConstNode.value,
    systemIdtf: 'concept_from_client_b',
  });
  const docBL1 = docB.elements.get(bL1.id)!;
  if (docBL1.kind === 'node') docBL1.content = { ...docBL1.content, data: 'hello-from-B' };
  const nextProjB = projectDocumentSemantics(docB);
  const repB = await b.engine.applyDelta(computeSemanticDelta(prevProjB, nextProjB, { ignoreScAddr: true }), {
    projection: nextProjB,
    previousProjection: prevProjB,
  });
  ctrlB.bindScAddrs(repB.assignedAddrs);
  const nFromBAddr = repB.assignedAddrs.get(nFromB.id)!;
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  assert.equal(deltasB.length, deltasBCountBefore, 'Client B must receive 0 echo deltas from its own push');
  const projA = projectDocumentSemantics(docA);
  const aFromB = [...projA.elements.values()].find((el) => el.scAddr === nFromBAddr);
  assert.ok(aFromB !== undefined && aFromB.parentId === c1.id && aFromB.systemIdtf === 'concept_from_client_b');
  assert.equal(projA.elements.get(l1.id)?.content?.data, 'hello-from-B');
  assert.deepEqual(validateDocument(docA), []);
  assert.deepEqual(validateDocument(docB), []);

  assert.equal(a.errors.length, 0);
  assert.equal(b.errors.length, 0);

  await a.engine.dispose();
  await b.engine.dispose();
  assert.equal(mem.activeEvents.size, 0, '0 leaked server subscriptions after both clients disconnect');
  assert.equal(scheduler.pendingCount, 0);
});

test('BeforeChangeLinkContent deferred commit is defeated by 120ms debounce, and maxBatchWaitMs prevents starvation', async () => {
  const { mem, scheduler, engine, errors } = createHarness({
    eventBatchDelayMs: 120,
    eventMaxBatchWaitMs: 400,
  });
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  const doc = createDocument();
  const link1 = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'stale-value' },
  });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const linkAddr = rep.assignedAddrs.get(link1.id)!;
  await scheduler.advanceBy(200);
  await flushMicrotasks(24);
  assert.equal(deltas.length, 0);

  // Fire BeforeChangeLinkContent at t=0, but defer writing 'fresh-value' until t=50ms!
  mem.emitExternalSetLinkContent(linkAddr, 'fresh-value', 'string', { deferCommitMs: 50, scheduler });

  // At t=119ms, debounce must NOT have flushed yet
  await advanceAndSettle(scheduler, 119, engine);
  assert.equal(deltas.length, 0);

  // At t=120ms, debounce flushes and reads 'fresh-value' (NOT 'stale-value'!)
  await advanceAndSettle(scheduler, 1, engine);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.updated.length, 1);
  assert.equal(deltas[0]!.updated[0]!.content?.data, 'fresh-value');

  // Anti-starvation: emit 10 events every 80ms (< 120ms debounce) -> MUST flush by maxBatchWaitMs (400ms)!
  const beforeStreamCount = deltas.length;
  for (let i = 0; i < 10; i++) {
    const nAddr = mem.seedNode(ScType.ConstNode);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, nAddr);
    await advanceAndSettle(scheduler, 80, engine);
  }
  assert.ok(
    deltas.length > beforeStreamCount,
    'Continuous event stream spaced < batchDelayMs must still flush via maxBatchWaitMs cap',
  );
  await advanceAndSettle(scheduler, 200, engine);

  const totalCreated = deltas.slice(beforeStreamCount).reduce((sum, d) => sum + d.created.length, 0);
  assert.equal(totalCreated, 10);
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Contour preservation for connector endpoints & authoritative BeforeEraseElement under immediate ScAddr recycling', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  // Push contour c1 containing node n1, plus standalone node n2
  const doc = createDocument();
  const c1 = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
      { x: 0, y: 200 },
    ],
    systemIdtf: 'c_preserve',
  });
  const n1 = createNode(doc, { parentId: c1.id, scType: ScType.ConstNode.value, systemIdtf: 'node_in_c1' });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_to_recycle' });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const n1Addr = rep.assignedAddrs.get(n1.id)!;
  const n2Addr = rep.assignedAddrs.get(n2.id)!;
  await scheduler.advanceBy(200);
  await flushMicrotasks(24);
  assert.equal(deltas.length, 0);

  // 1. External agent creates a new pair n1 -> extNode and adds the pair + extNode to workspace.
  //    n1 must NOT be emitted in `updated` or yanked out of contour `c1`!
  const extAddr = mem.seedKeynode('ext_target', ScType.ConstNode);
  const pairAddr = mem.seedEdge(ScType.ConstPermPosArc, n1Addr, extAddr);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, extAddr);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, pairAddr);
  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.updated.length, 0, 'Existing endpoint n1 must NOT be spuriously updated or removed from c1');
  const createdPair = deltas[0]!.created.find((el) => el.scAddr === pairAddr);
  assert.ok(createdPair !== undefined && createdPair.kind === 'pair');
  assert.equal(createdPair.beginId, n1.id);

  // 2. External agent deletes n2 (firing BeforeEraseElement(n2Addr)), AND 10ms later (inside 120ms batch!)
  //    an unrelated agent allocates nodes outside workspace until the exact `n2Addr` is recycled from LIFO free-list!
  mem.emitExternalDelete([n2Addr]);
  await scheduler.advanceBy(10);
  let recycledAddr = 0;
  for (let i = 0; i < 16 && recycledAddr !== n2Addr; i++) {
    recycledAddr = mem.seedNode(ScType.ConstNode);
  }
  assert.equal(recycledAddr, n2Addr, 'MockScMemory LIFO free-list must immediately recycle n2Addr');

  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 2);
  assert.deepEqual(deltas[1]!.deletedIds, [n2.id], 'BeforeEraseElement must delete n2 even when n2Addr was recycled');
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Reconnect handles transient network drop (offline deletion prune) AND full server restart (sessionMarker reset)', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const statuses: ScConnectionStatus[] = [];
  const deltas: ScMemoryDelta[] = [];
  const resets: ScSessionResetEvent[] = [];
  engine.subscribeStatus((s) => statuses.push(s));
  engine.subscribeDelta((d) => deltas.push(d));
  engine.subscribeSessionReset((e) => resets.push(e));

  await engine.connect('ws://127.0.0.1:8090');

  const doc = createDocument();
  const keepN = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'keep_node' });
  const dropN = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'drop_node' });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const dropAddr = rep.assignedAddrs.get(dropN.id)!;
  const keepAddr = rep.assignedAddrs.get(keepN.id)!;
  await scheduler.advanceBy(200);
  await flushMicrotasks(24);
  assert.equal(deltas.length, 0);

  // --- Phase A: Transient network drop (same server instance) ---
  mem.simulateNetworkDrop();
  assert.equal(engine.status, 'reconnecting');

  // While offline, an agent erases `dropN` on the server
  await mem.deleteElements([dropAddr]);

  // Advance past reconnect backoff (200ms) -> auto-reconnects & reconciles!
  await scheduler.advanceBy(250);
  await flushMicrotasks(24);
  await engine.whenReady();
  assert.equal(engine.status, 'connected');
  assert.equal(resets.length, 0, 'Transient drop on same server must NOT trigger server_restarted reset');
  assert.equal(deltas.length, 1);
  assert.deepEqual(deltas[0]!.deletedIds, [dropN.id]);

  // Live events still work after reconnect on surviving workspace & keepN
  const afterReconnectNode = mem.seedKeynode('after_reconnect_node', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, afterReconnectNode);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 2);
  assert.ok(deltas[1]!.created.some((el) => el.scAddr === afterReconnectNode));
  assert.ok(mem.has(keepAddr));

  // --- Phase B: Full server restart (identical built-in keynode ScAddrs, wiped ephemeral sessionMarker!) ---
  mem.simulateServerRestart();
  assert.equal(engine.status, 'reconnecting');

  await scheduler.advanceBy(250);
  await flushMicrotasks(24);
  await engine.whenReady();
  assert.equal(engine.status, 'connected');
  assert.equal(resets.length, 1, 'Server restart must fire ScSessionResetEvent via vanished sessionMarker');
  assert.equal(resets[0]!.reason, 'server_restarted');
  assert.ok(resets[0]!.clearedElementIds.includes(keepN.id));
  assert.equal(engine.ledger.getStats().workspaceMembershipArcs, 0);
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0, '0 leaked server subscriptions after restart + dispose');
  assert.equal(scheduler.pendingCount, 0);
});

test('Rollback on partial Push failure suppresses both create and rollback-delete echoes, and endpoint switch resets cleanly', async () => {
  const { mem, scheduler, engine } = createHarness();
  mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  const resets: ScSessionResetEvent[] = [];
  engine.subscribeDelta((d) => deltas.push(d));
  engine.subscribeSessionReset((e) => resets.push(e));

  await engine.connect('ws://127.0.0.1:8090');

  // Seed one valid link so we can trigger a partial failure on `setLinkContents` while also creating a new node!
  const doc1 = createDocument();
  const l1 = createNode(doc1, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'init' },
  });
  const rep1 = await engine.pushProjection(projectDocumentSemantics(doc1));
  l1.scAddr = rep1.assignedAddrs.get(l1.id);
  await scheduler.advanceBy(200);
  await flushMicrotasks(24);
  assert.equal(deltas.length, 0);

  // Now push a batch that creates `n_fail` AND updates `l1`, injecting failure on `setLinkContents` -> triggers rollback!
  createNode(doc1, { scType: ScType.ConstNode.value, systemIdtf: 'rolled_back_node' });
  l1.content = { ...l1.content, data: 'will-fail' };
  mem.failNextSetLinkContentsError = new ScServerError('RPC_ERROR', 'Simulated mid-tx link failure');

  await assert.rejects(
    () => engine.pushProjection(projectDocumentSemantics(doc1)),
    (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && /Simulated mid-tx/.test(err.message),
  );

  await scheduler.advanceBy(300);
  await flushMicrotasks(24);
  assert.equal(deltas.length, 0, 'Rolled-back creation + rollback deletion must produce 0 ghost deltas');

  // Switch endpoint -> emits endpoint_changed with previously tracked IDs and leaves 0 leaked subscriptions
  await engine.connect('ws://127.0.0.1:8091');
  assert.equal(resets.length, 1);
  assert.equal(resets[0]!.reason, 'endpoint_changed');
  assert.deepEqual(resets[0]!.clearedElementIds, [l1.id]);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('100-cycle stress test: alternating pushes (before/after echo timing) + external agent mutations -> 0 echo loops, 0 leaks', async () => {
  const { mem, scheduler, engine, errors } = createHarness({ eventBatchDelayMs: 50, eventMaxBatchWaitMs: 200 });
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const receivedExternalAddrs = new Set<ScAddr>();
  const ownIds = new Set<string>();
  const receivedLocalIds = new Set<string>();
  engine.subscribeDelta((delta) => {
    for (const el of delta.created) {
      if (el.scAddr !== undefined) receivedExternalAddrs.add(el.scAddr);
      if (ownIds.has(el.id)) receivedLocalIds.add(el.id);
    }
    for (const el of delta.updated) {
      if (ownIds.has(el.id)) receivedLocalIds.add(el.id);
    }
  });

  await engine.connect('ws://127.0.0.1:8090');

  const expectedExternalAddrs = new Set<ScAddr>();
  const ownAddrs = new Set<ScAddr>();
  const doc = createDocument();
  let prevProj = projectDocumentSemantics(doc);

  for (let i = 0; i < 100; i++) {
    mem.eventDeliveryMode = i % 2 === 0 ? 'before-response' : 'after-response';

    // Our own incremental push of one new node
    const ownNode = createNode(doc, { scType: ScType.ConstNode.value });
    ownIds.add(ownNode.id);
    const nextProj = projectDocumentSemantics(doc);
    const outDelta = computeSemanticDelta(prevProj, nextProj, { ignoreScAddr: true });
    const rep = await engine.applyDelta(outDelta, { projection: nextProj, previousProjection: prevProj });
    const assigned = rep.assignedAddrs.get(ownNode.id)!;
    assert.ok(assigned > 0);
    ownNode.scAddr = assigned;
    ownAddrs.add(assigned);
    prevProj = projectDocumentSemantics(doc);

    // External agent adds one node to workspace
    const extAddr = mem.seedNode(ScType.ConstNodeClass);
    expectedExternalAddrs.add(extAddr);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, extAddr);

    await scheduler.advanceBy(60);
    await flushMicrotasks(8);
  }

  await scheduler.advanceBy(300);
  await flushMicrotasks(12);

  // Verify 0 echo loops (none of our 100 own nodes echoed back) and 100% of external agent nodes arrived!
  assert.equal(receivedLocalIds.size, 0, 'Own pushed nodes must NEVER echo back');
  for (const ownAddr of ownAddrs) {
    assert.ok(!receivedExternalAddrs.has(ownAddr), `Own pushed addr ${ownAddr} echoed as external!`);
  }
  assert.equal(receivedExternalAddrs.size, expectedExternalAddrs.size);
  for (const extAddr of expectedExternalAddrs) {
    assert.ok(receivedExternalAddrs.has(extAddr), `External agent addr ${extAddr} was lost!`);
  }
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0, '0 leaked server subscriptions after 100 cycles');
  assert.equal(scheduler.pendingCount, 0, '0 leaked timers after 100 cycles');
});

test('End-to-end integration: EditorController gesture pause + applyExternalDelta + computeIncrementalLayout (0px pinned shift)', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const doc = createDocument();
  const n1 = createNode(doc, {
    pos: { x: 100, y: 100 },
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'pinned_a',
  });
  const n2 = createNode(doc, {
    pos: { x: 320, y: 100 },
    scType: ScType.ConstNode.value,
    systemIdtf: 'pinned_b',
  });
  const controller = new EditorController(doc);

  await engine.connect('ws://127.0.0.1:8090');
  const rep = await engine.pushProjection(projectDocumentSemantics(controller.getDocument()));
  controller.bindScAddrs(rep.assignedAddrs);
  const n1Addr = rep.assignedAddrs.get(n1.id)!;
  await advanceAndSettle(scheduler, 200, engine);

  // Coordinator pattern (Phase 2.4 preview): buffer incoming deltas while a pointer gesture is active!
  const bufferedDeltas: ScMemoryDelta[] = [];
  const flushBufferedToController = () => {
    while (bufferedDeltas.length > 0 && controller.getGesture() === null) {
      const delta = bufferedDeltas.shift()!;
      const pinnedIds = new Set(controller.getDocument().elements.keys());
      const res = controller.applyExternalDelta(delta, { recordInHistory: false });
      if (res.createdIds.length > 0) {
        const before = captureLayoutState(controller.getDocument());
        const after = computeIncrementalLayout(controller.getDocument(), pinnedIds);
        const cmd = new ApplyLayoutCommand(after, before);
        cmd.execute(controller.getDocument());
      }
    }
  };

  engine.subscribeDelta((delta) => {
    bufferedDeltas.push(delta);
    if (controller.getGesture() === null) {
      flushBufferedToController();
    }
  });

  // Start an active drag gesture on n1 (Select tool is default)
  const sampleBase = {
    pointerId: 1,
    pointerType: 'mouse' as const,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    pressure: 0.5,
    isPrimary: true,
    timeStamp: 100,
  };
  controller.onPointerDown({ ...sampleBase, x: 100, y: 100, button: 0, buttons: 1 });
  controller.onPointerMove({ ...sampleBase, x: 140, y: 130, button: 0, buttons: 1 });
  assert.notEqual(controller.getGesture(), null, 'Drag gesture must be active');

  // External agent injects 2 new nodes + 2 pairs connected to n1 WHILE drag is active!
  const agent1 = mem.seedKeynode('agent_result_1', ScType.ConstNode);
  const agent2 = mem.seedKeynode('agent_result_2', ScType.ConstNode);
  const agentArc = mem.seedEdge(ScType.ConstPermPosArc, n1Addr, agent1);
  const agentArc2 = mem.seedEdge(ScType.ConstCommonArc, agent1, agent2);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, agent1);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, agent2);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, agentArc);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, agentArc2);

  await advanceAndSettle(scheduler, 200, engine);

  // Delta MUST remain buffered while gesture is active (no mid-drag crash!)
  assert.equal(bufferedDeltas.length, 1);
  assert.equal(controller.getDocument().elements.size, 2);

  // Finish drag gesture and record exact pinned positions
  controller.onPointerUp({ ...sampleBase, x: 140, y: 130, button: 0, buttons: 0 });
  assert.equal(controller.getGesture(), null);
  const pinnedN1Before = { x: n1.pos.x, y: n1.pos.y };
  const pinnedN2Before = { x: n2.pos.x, y: n2.pos.y };

  // Flush buffered delta + incremental layout
  flushBufferedToController();

  assert.equal(bufferedDeltas.length, 0);
  assert.equal(controller.getDocument().elements.size, 6, '2 pinned + 2 agent nodes + 2 agent pairs');
  assert.equal(n1.pos.x, pinnedN1Before.x, 'Pinned node n1.pos.x must move 0 pixels');
  assert.equal(n1.pos.y, pinnedN1Before.y, 'Pinned node n1.pos.y must move 0 pixels');
  assert.equal(n2.pos.x, pinnedN2Before.x, 'Pinned node n2.pos.x must move 0 pixels');
  assert.equal(n2.pos.y, pinnedN2Before.y, 'Pinned node n2.pos.y must move 0 pixels');

  for (const el of controller.getDocument().elements.values()) {
    if (el.kind === 'node') {
      assert.ok(Number.isFinite(el.pos.x) && Number.isFinite(el.pos.y), `Node ${el.id} must have finite coordinates`);
    }
  }

  // Undo of the user's drag must still work cleanly without crashing!
  assert.equal(controller.undo(), true);
  assert.equal(n1.pos.x, 100);
  assert.equal(n1.pos.y, 100);
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Negative invariants: invalid workspaceIdtf, invalid watchStructure, post-dispose connect, and throwing listener isolation', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();

  // 1. Invalid workspaceIdtf in constructor
  assert.throws(
    () => new OstisSyncEngine({ webSocketFactory: mem.createWebSocketFactory(), workspaceIdtf: 'bad idtf' }),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'VALIDATION_ERROR' && /Invalid workspaceIdtf/.test(err.message),
  );
  assert.throws(
    () => new OstisSyncEngine({ webSocketFactory: mem.createWebSocketFactory(), workspaceIdtf: 'кириллица' }),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'VALIDATION_ERROR' && /Invalid workspaceIdtf/.test(err.message),
  );

  const { engine, errors } = createHarness({ mem, scheduler });

  // 2. Invalid workspaceIdtf in setWorkspaceIdtf
  assert.throws(
    () => engine.setWorkspaceIdtf('not valid!'),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'VALIDATION_ERROR' && /Invalid workspaceIdtf/.test(err.message),
  );

  // 3. Invalid ScAddrs in watchStructure
  for (const badAddr of [0, -5, 1.5, 0x1_0000_0000, Number.NaN]) {
    await assert.rejects(
      () => engine.watchStructure(badAddr),
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'VALIDATION_ERROR' && /positive ScAddr/.test(err.message),
    );
  }

  // 4. Throwing status & delta listeners must NOT break subsequent listeners
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const goodStatuses: ScConnectionStatus[] = [];
  const goodDeltas: ScMemoryDelta[] = [];

  engine.subscribeStatus(() => {
    throw new Error('boom status listener');
  });
  engine.subscribeStatus((s) => goodStatuses.push(s));

  engine.subscribeDelta(() => {
    throw new Error('boom delta listener');
  });
  engine.subscribeDelta((d) => goodDeltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');
  assert.ok(goodStatuses.includes('connected'));

  const extNode = mem.seedKeynode('isolated_listener_node', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, extNode);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(goodDeltas.length, 1);
  assert.ok(errors.some((e) => e.code === 'PROTOCOL_ERROR'));

  // 5. Post-dispose connect rejects cleanly with TRANSPORT_CLOSED
  await engine.dispose();
  await assert.rejects(
    () => engine.connect('ws://127.0.0.1:8090'),
    (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED' && /disposed/.test(err.message),
  );
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Concurrent watchStructure vs disconnect() race rolls back late-created subscriptions (0 leaks)', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const extraStruct = mem.seedKeynode('struct_race', ScType.ConstNodeStructure);

  let holdNextEventCreate = false;
  const heldCreates: Array<() => void> = [];
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory({
      onSocket: (ws) => {
        const origOnSend = ws.onSend;
        ws.onSend = (raw, frame, sock) => {
          if (
            holdNextEventCreate &&
            frame.type === 'events' &&
            typeof frame.payload === 'object' &&
            frame.payload !== null &&
            'create' in frame.payload
          ) {
            holdNextEventCreate = false;
            heldCreates.push(() => origOnSend?.(raw, frame, sock));
            return;
          }
          origOnSend?.(raw, frame, sock);
        };
      },
    }),
    scheduler,
  });

  await engine.connect('ws://127.0.0.1:8090');
  holdNextEventCreate = true;
  const watchPromise = engine.watchStructure(extraStruct);
  await flushMicrotasks(8);
  assert.equal(heldCreates.length, 1, 'First events.create RPC must be paused in-flight');

  // Start disconnect() WHILE events.create is still in-flight!
  const disconnectPromise = engine.disconnect();
  await flushMicrotasks(8);

  // Release the paused events.create frame -> EventBridge epoch guard must immediately destroy it!
  heldCreates.shift()!();
  await Promise.all([watchPromise, disconnectPromise]);

  assert.equal(mem.activeEvents.size, 0, 'Late-arriving subscription during disconnect MUST be rolled back');
  assert.equal(scheduler.pendingCount, 0);
  await engine.dispose();
});

test('Contour detach moves live element to NO_PARENT; workspace detach deletes from canvas while element stays alive in KB', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  const doc = createDocument();
  const c1 = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
      { x: 0, y: 200 },
    ],
    systemIdtf: 'c_detach',
  });
  const n1 = createNode(doc, { parentId: c1.id, scType: ScType.ConstNode.value, systemIdtf: 'node_in_c_detach' });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_in_ws_only' });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const n1Addr = rep.assignedAddrs.get(n1.id)!;
  const n2Addr = rep.assignedAddrs.get(n2.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  // 1. Erase ONLY the contour membership arc `c1 -> n1` (leaving n1 alive in KB & workspace!)
  const contourArc = engine.ledger.getContourMembershipArc(c1.id, n1.id);
  assert.ok(contourArc !== undefined && contourArc.arcAddr > 0);
  mem.emitExternalDelete([contourArc.arcAddr]);
  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.deletedIds.length, 0, 'Detaching from contour must NOT delete live node');
  const detached = deltas[0]!.updated.find((el) => el.id === n1.id);
  assert.ok(detached !== undefined);
  assert.equal(detached.parentId, '0');
  assert.equal(detached.memberContourIds, undefined);
  assert.ok(mem.has(n1Addr), 'n1 must still exist in sc-memory');

  // 2. Erase ONLY the workspace membership arc `workspace -> n2` (leaving n2 alive in KB!)
  const wsArc = engine.ledger.getWorkspaceMembershipArc('ostis_studio_workspace', n2.id);
  assert.ok(wsArc !== undefined && wsArc.arcAddr > 0);
  mem.emitExternalDelete([wsArc.arcAddr]);
  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 2);
  assert.deepEqual(deltas[1]!.deletedIds, [n2.id], 'Detaching from workspace removes element from workspace view');
  assert.ok(mem.has(n2Addr), 'n2 must still exist in sc-memory after workspace detach');
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Foreign eventId coexistence (Phase 2.4 actionRunner pattern), pruneExpired(), and immediate flushPendingEvents()', async () => {
  const { mem, scheduler, engine, errors } = createHarness({ eventBatchDelayMs: 500 });
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  // Direct subscription created outside EventBridge (simulating Phase 2.4 actionRunner)
  const actionNode = mem.seedNode(ScType.ConstNode);
  const actionFinished = mem.seedKeynode('action_finished', ScType.ConstNodeClass);
  const [foreignEventId] = await engine.client.createEvents([
    { type: SC_EVENT_TYPE.AfterGenerateIncomingArc, addr: actionNode },
  ]);
  const foreignFrames: number[] = [];
  const unsubForeign = engine.client.subscribeEvent((frame) => {
    if (frame.eventId === foreignEventId) foreignFrames.push(frame.otherAddr);
  });

  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, actionFinished, actionNode);
  await advanceAndSettle(scheduler, 600, engine);

  assert.deepEqual(foreignFrames, [actionFinished], 'Direct client subscriber must receive foreign event');
  assert.equal(deltas.length, 0, 'EventBridge MUST silently ignore foreign eventIds');
  unsubForeign();
  await engine.client.destroyEvents([foreignEventId!]);

  // Immediate flushPendingEvents() flushes without waiting for 500ms batchDelayMs
  const fastNode = mem.seedKeynode('immediate_flush_node', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, fastNode);
  assert.equal(deltas.length, 0);
  await engine.flushPendingEvents();
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.created[0]!.scAddr, fastNode);

  // EchoSuppressor.pruneExpired() returns exact evicted count
  engine.echoSuppressor.registerUpdatedLinkAddrs([9001, 9002]);
  engine.echoSuppressor.registerDeletedAddrs([9003]);
  await scheduler.advanceBy(6_000);
  assert.equal(engine.echoSuppressor.pruneExpired(), 4);
  assert.equal(engine.echoSuppressor.getStats().exactSignatureCount, 0);
  assert.equal(engine.echoSuppressor.getStats().erasedAddrCount, 0);
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Full OstisSyncEngine surface: pullStructure, pullNeighborhood, searchByText, searchByTemplate, setWorkspaceIdtf, narrow ScMemorySyncPort.applyDelta', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  const ws1 = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const ws2 = mem.seedKeynode('alt_workspace', ScType.ConstNodeStructure);
  const conceptA = mem.seedKeynode('concept_engine_surface', ScType.ConstNodeClass);
  mem.seedMainIdtf(conceptA, 'lang_ru', 'Поверхность движка');
  const conceptB = mem.seedKeynode('concept_neighbor', ScType.ConstNode);
  const arcAB = mem.seedEdge(ScType.ConstPermPosArc, conceptA, conceptB);
  mem.seedEdge(ScType.ConstPermPosArc, ws1, conceptA);
  mem.seedEdge(ScType.ConstPermPosArc, ws1, conceptB);
  mem.seedEdge(ScType.ConstPermPosArc, ws1, arcAB);

  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  // 1. searchByText
  const hits = await engine.searchByText('Поверхность');
  assert.ok(hits.some((h) => h.addr === conceptA));

  // 2. pullStructure + automatic live watching of pulled elements
  const pulled = await engine.pullStructure('ostis_studio_workspace');
  assert.equal(pulled.rootAddr, ws1);
  assert.equal(pulled.projection.elements.size, 3);

  // 3. pullNeighborhood + searchByTemplate
  const hood = await engine.pullNeighborhood(conceptA, { maxEdges: 10 });
  assert.ok(hood.projection.elements.size >= 2);
  const tmpl = await engine.searchByTemplate({
    kind: 'triples',
    triples: [
      [
        { type: 'addr', value: conceptA },
        { type: 'type', value: ScType.VarPermPosArc, alias: '_a' },
        { type: 'type', value: ScType.Unknown, alias: '_b' },
      ],
    ],
  });
  assert.equal(tmpl.matches.length, 1);

  // 4. Narrow ScMemorySyncPort.applyDelta (WITHOUT options.projection — synthesized from tracked state!)
  const newNodeProj = {
    id: 'narrow_new',
    kind: 'node' as const,
    scType: ScType.ConstNode.value,
    systemIdtf: 'narrow_port_node',
    mainIdtfs: {},
    parentId: '0',
    content: { kind: 'empty' as const, mimeType: '', fileName: '', visible: false, data: '' },
  };
  const applyReport = await engine.applyDelta({ created: [newNodeProj], updated: [], deletedIds: [] });
  assert.ok((applyReport.assignedAddrs.get('narrow_new') ?? 0) > 0);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0, 'Own narrow applyDelta must be echo-suppressed');

  // 5. Switch workspace via setWorkspaceIdtf -> starts watching ws2 and drops ws1 watches!
  engine.setWorkspaceIdtf('alt_workspace');
  await flushMicrotasks(24);
  await engine.whenReady();
  assert.equal(engine.workspaceIdtf, 'alt_workspace');
  assert.equal(engine.workspaceAddr, ws2);

  const ws2Node = mem.seedKeynode('ws2_only_node', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, ws2, ws2Node);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.created[0]!.scAddr, ws2Node);

  // 6. watchStructure + unwatchStructure + trackProjection verified with real subscriptions & deltas (Anti-Fake Rule 6)
  const ws3 = mem.seedKeynode('extra_watched_ws3', ScType.ConstNodeStructure);
  const subsBeforeWatch = engine.eventBridge.activeSubscriptionCount;
  await engine.watchStructure(ws3);
  assert.equal(
    engine.eventBridge.activeSubscriptionCount,
    subsBeforeWatch + 3,
    'watchStructure(ws3) must add 3 live server subscriptions',
  );
  const watchedWs3Node = mem.seedKeynode('ws3_watched_node', ScType.ConstNode);
  const watchedWs3Arc = mem.emitExternalCreateEdge(ScType.ConstPermPosArc, ws3, watchedWs3Node);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[1]!.created[0]!.scAddr, watchedWs3Node);

  // Detaching from extra watched structure `ws3` MUST emit deletedIds (M2!)
  mem.emitExternalDelete([watchedWs3Arc]);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 3);
  assert.equal(deltas[2]!.deletedIds.length, 1);

  await engine.unwatchStructure(ws3);
  assert.equal(engine.eventBridge.activeSubscriptionCount, subsBeforeWatch);
  const unwatchedWs3Node = mem.seedKeynode('ws3_unwatched_node', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, ws3, unwatchedWs3Node);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 3, 'unwatchStructure(ws3) must stop delivering ws3 events');

  await engine.trackProjection(pulled.projection);
  const trackedConcept = [...pulled.projection.elements.values()].find((e) => e.scAddr === conceptB)!;
  const trackedArc = [...pulled.projection.elements.values()].find((e) => e.scAddr === arcAB)!;
  mem.emitExternalDelete([conceptB]);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 4);
  assert.deepEqual([...deltas[3]!.deletedIds].sort(), [trackedConcept.id, trackedArc.id].sort());
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0, '0 leaked server subscriptions after full API workout');
  assert.equal(scheduler.pendingCount, 0);
});

test('Non-membership outgoing arcs on contours/workspace never forge or break membership, and contour moves/cycles stay valid', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  const doc = createDocument();
  const c1 = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 120, y: 0 },
      { x: 120, y: 120 },
      { x: 0, y: 120 },
    ],
    systemIdtf: 'c_one',
  });
  const c2 = createContour(doc, {
    points: [
      { x: 200, y: 0 },
      { x: 320, y: 0 },
      { x: 320, y: 120 },
      { x: 200, y: 120 },
    ],
    systemIdtf: 'c_two',
  });
  const nIn = createNode(doc, { parentId: c1.id, scType: ScType.ConstNode.value, systemIdtf: 'node_inside' });
  const nOut = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'node_outside' });

  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const c1Addr = rep.assignedAddrs.get(c1.id)!;
  const c2Addr = rep.assignedAddrs.get(c2.id)!;
  const nInAddr = rep.assignedAddrs.get(nIn.id)!;
  const nOutAddr = rep.assignedAddrs.get(nOut.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  // 1. Non-membership CommonArc `c1 => nOut` must NOT yank `nOut` into `c1`!
  mem.emitExternalCreateEdge(ScType.ConstCommonArc, c1Addr, nOutAddr);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0, 'ConstCommonArc from contour must NOT be misclassified as contour membership');

  // 2. Adding a brand-new `nrel_main_idtf` to `c1` refreshes `c1.mainIdtfs` without adding the link as a member!
  const nrelMain = mem.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
  const langRu = mem.seedKeynode('lang_ru', ScType.ConstNodeClass);
  const titleLink = mem.seedLink(ScType.ConstNodeLink, 'Новый контур', 'string');
  const titleCommonArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, c1Addr, titleLink);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, titleCommonArc);
  mem.seedEdge(ScType.ConstPermPosArc, langRu, titleLink);
  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.created.length, 0, 'nrel_main_idtf link on contour must NOT appear as standalone node');
  const refreshedC1 = deltas[0]!.updated.find((el) => el.id === c1.id);
  assert.ok(refreshedC1 !== undefined && refreshedC1.kind === 'contour');
  assert.equal(refreshedC1.mainIdtfs['lang_ru'], 'Новый контур');

  // 3. Creating & deleting a CommonArc `c1 => nIn` must NOT detach `nIn` while real `c1 -> nIn` arc is intact!
  const nonMemberArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, c1Addr, nInAddr);
  mem.emitExternalDelete([nonMemberArc]);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 1, 'Erasing non-membership arc must NOT detach live contour member');
  assert.ok(engine.ledger.getContourMembershipArc(c1.id, nIn.id) !== undefined);

  // 4. Moving `nIn` from `c1` to `c2` within the same 120ms batch updates parentId cleanly to `c2.id`
  const oldC1Arc = engine.ledger.getContourMembershipArc(c1.id, nIn.id)!;
  mem.emitExternalDelete([oldC1Arc.arcAddr]);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, c2Addr, nInAddr);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 2);
  const moved = deltas[1]!.updated.find((el) => el.id === nIn.id);
  assert.ok(moved !== undefined);
  assert.equal(moved.parentId, c2.id);
  assert.deepEqual(moved.memberContourIds, [c2.id]);

  // 5. Mutual contour cycle `c1 -> c2` + `c2 -> c1` must NOT emit a parentId cycle (full EditorController + validateDocument check!)
  const ctrl = new EditorController(doc);
  ctrl.bindScAddrs(rep.assignedAddrs);
  for (const prevDelta of deltas) {
    const applied = ctrl.applyExternalDelta(prevDelta, { recordInHistory: false });
    assert.deepEqual(applied.warnings, []);
  }
  const deltaCountBeforeCycle = deltas.length;
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, c1Addr, c2Addr);
  await advanceAndSettle(scheduler, 200, engine);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, c2Addr, c1Addr);
  await advanceAndSettle(scheduler, 200, engine);
  for (const cycleDelta of deltas.slice(deltaCountBeforeCycle)) {
    const applied = ctrl.applyExternalDelta(cycleDelta, { recordInHistory: false });
    assert.deepEqual(applied.warnings, []);
  }
  assert.deepEqual(
    validateDocument(ctrl.getDocument()),
    [],
    'Full document must remain acyclic and valid after mutual contour cycle',
  );
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Same-batch add+detach creates 0 ghost nodes, and ScAddr recycling purges stale BeforeEraseElement signatures', async () => {
  // 1. EchoSuppressor: stale BeforeEraseElement exact signature must be purged on external & deferred nested recycle
  const echoScheduler = new FakeScheduler();
  const echo = new EchoSuppressor({ ttlMs: 5_000, scheduler: echoScheduler });
  echo.registerDeletedAddrs([42]);
  assert.equal(echo.processIncoming(makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, 10, 100, 42)).length, 1);
  assert.equal(
    echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseElement, 42, 0, 0)).length,
    1,
    'External BeforeEraseElement on recycled addr 42 must NOT be swallowed by stale exact signature',
  );

  // Nested mutation: delete 55 (stages cascade erase), inner create recycles 55 -> staged erase suppressed, later external erase delivered!
  const tok = echo.beginMutation();
  echo.registerDeletedAddrs([55]);
  assert.deepEqual(echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseOutgoingArc, 10, 101, 55)), []);
  echo.registerCreatedAddrs([55]);
  assert.deepEqual(echo.endMutation(tok), [], 'Staged cascade erase before recycle must still be suppressed');
  assert.equal(
    echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseElement, 55, 0, 0)).length,
    1,
    'Post-drain external BeforeEraseElement on recycled addr 55 must be delivered',
  );

  // 2. EventBridge: same-batch add + detach of temp node in workspace -> 0 ghost nodes!
  const { mem, scheduler, engine, errors } = createHarness();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));
  await engine.connect('ws://127.0.0.1:8090');

  const tmpAddr = mem.seedKeynode('transient_node', ScType.ConstNode);
  const tmpArc = mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, tmpAddr);
  mem.emitExternalDelete([tmpArc]);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0, 'Same-batch add+detach of untracked node must produce 0 ghost deltas');

  // 3. Same-batch add to contour + delete + immediate LIFO ScAddr recycle -> authoritative delete!
  const doc = createDocument();
  const c1 = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
    systemIdtf: 'c_recycle_batch',
  });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n_recycle_batch' });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const c1Addr = rep.assignedAddrs.get(c1.id)!;
  const n1Addr = rep.assignedAddrs.get(n1.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, c1Addr, n1Addr);
  mem.emitExternalDelete([n1Addr]);
  let recycled = 0;
  for (let i = 0; i < 16 && recycled !== n1Addr; i++) recycled = mem.seedNode(ScType.ConstNode);
  assert.equal(recycled, n1Addr);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 1);
  assert.deepEqual(deltas[0]!.deletedIds, [n1.id]);
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Mid-flush BeforeChangeLinkContent preserves batchDelayMs debounce, and queued reconcileSubscriptions aborts on disconnect', async () => {
  const { mem, scheduler, engine, errors } = createHarness({ eventBatchDelayMs: 120, eventMaxBatchWaitMs: 500 });
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  const doc = createDocument();
  const link = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'OLD' },
  });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const linkAddr = rep.assignedAddrs.get(link.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  // Trigger batch 1; while batch 1 is inside `check_elements`, emit deferred BeforeChangeLinkContent (50ms commit)
  const triggerNode = mem.seedNode(ScType.ConstNode);
  let injected = false;
  mem.onBeforeWireReply = (frame) => {
    if (!injected && frame.type === 'check_elements') {
      injected = true;
      mem.emitExternalSetLinkContent(linkAddr, 'NEW', 'string', { deferCommitMs: 50, scheduler });
    }
  };
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, triggerNode);

  // Batch 1 flushes at t=120ms -> link update MUST wait its own 120ms debounce (NOT flush at 0ms reading 'OLD'!)
  await advanceAndSettle(scheduler, 120, engine);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0]!.created.length, 1);
  assert.equal(deltas[0]!.updated.length, 0);

  // At t=240ms, batch 2 flushes after deferred commit wrote 'NEW'
  await advanceAndSettle(scheduler, 120, engine);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[1]!.updated.length, 1);
  assert.equal(deltas[1]!.updated[0]!.content?.data, 'NEW');

  // Queued reconcileSubscriptions before resetLocalState() must abort instead of repopulating desiredWatches
  const s1 = mem.seedKeynode('s_queued_1', ScType.ConstNodeStructure);
  const s2 = mem.seedKeynode('s_queued_2', ScType.ConstNodeStructure);
  const p1 = engine.watchStructure(s1);
  const p2 = engine.watchStructure(s2);
  const pDisc = engine.disconnect();
  await Promise.all([p1, p2, pDisc]);
  assert.equal(mem.activeEvents.size, 0, 'Queued watchStructure ops aborted by disconnect must leak 0 subscriptions');
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(scheduler.pendingCount, 0);
});

test('setWorkspaceIdtf races + whenReady(), connect() abort on disconnect, offline contour/workspace delete, and watchElementConnectors exclusion', async () => {
  // 1. Out-of-order setWorkspaceIdtf + whenReady() without manual flushMicrotasks
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const ws1 = mem.seedKeynode('ws_race_1', ScType.ConstNodeStructure);
  const ws2 = mem.seedKeynode('ws_race_2', ScType.ConstNodeStructure);

  let holdFirstWs1Find = false;
  const heldWs1Replies: Array<() => void> = [];
  let holdPrefetch = false;
  const heldPrefetchReplies: Array<() => void> = [];

  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory({
      onSocket: (ws) => {
        const origOnSend = ws.onSend;
        ws.onSend = (raw, frame, sock) => {
          if (frame.type === 'keynodes' && Array.isArray(frame.payload)) {
            const reqs = frame.payload as Array<{ command: string; idtf: string }>;
            if (holdFirstWs1Find && reqs.length === 1 && reqs[0]!.idtf === 'ws_race_1') {
              holdFirstWs1Find = false;
              heldWs1Replies.push(() => origOnSend?.(raw, frame, sock));
              return;
            }
            if (holdPrefetch && reqs.length > 1) {
              holdPrefetch = false;
              heldPrefetchReplies.push(() => origOnSend?.(raw, frame, sock));
              return;
            }
          }
          origOnSend?.(raw, frame, sock);
        };
      },
    }),
    scheduler,
    watchElementConnectors: true,
    transportOptions: {
      reconnectBaseDelayMs: 200,
      reconnectMaxDelayMs: 800,
      reconnectJitterRatio: 0,
      handshakeTimeoutMs: 500,
      requestTimeoutMs: 2_000,
    },
  });

  // 1a. connect() aborted mid-prefetch by disconnect() MUST reject with TRANSPORT_CLOSED!
  holdPrefetch = true;
  const abortedConnect = engine.connect('ws://127.0.0.1:8090');
  await flushMicrotasks(12);
  assert.equal(heldPrefetchReplies.length, 1, 'prefetchCoreKeynodes must be paused');
  const discAbort = engine.disconnect();
  heldPrefetchReplies.shift()!();
  await assert.rejects(
    () => abortedConnect,
    (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED' && /aborted/i.test(err.message),
  );
  await discAbort;

  // 1b. Reconnect cleanly and race setWorkspaceIdtf('ws_race_1') -> setWorkspaceIdtf('ws_race_2')
  await engine.connect('ws://127.0.0.1:8090');
  holdFirstWs1Find = true;
  engine.setWorkspaceIdtf('ws_race_1');
  await flushMicrotasks(8);
  assert.equal(heldWs1Replies.length, 1, 'First ws_race_1 findKeynode must be paused');
  engine.setWorkspaceIdtf('ws_race_2');
  await engine.whenReady();
  assert.equal(engine.workspaceAddr, ws2, 'whenReady() must settle to ws_race_2 without manual flushMicrotasks');
  // Release stale ws_race_1 reply -> monotonic workspaceSeq must ignore it!
  heldWs1Replies.shift()!();
  await flushMicrotasks(12);
  assert.equal(engine.workspaceAddr, ws2, 'Stale out-of-order findKeynode reply must NOT overwrite workspaceAddr');
  assert.ok(ws1 > 0);

  // 2. watchElementConnectors: true must hydrate external peer connectors WITHOUT pulling workspace or workspace arcs!
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));
  const doc = createDocument();
  const c1 = createContour(doc, {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
    systemIdtf: 'c_offline_gone',
  });
  const n1 = createNode(doc, { parentId: c1.id, scType: ScType.ConstNode.value, systemIdtf: 'n_survives_contour' });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const c1Addr = rep.assignedAddrs.get(c1.id)!;
  const n1Addr = rep.assignedAddrs.get(n1.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  const peerAddr = mem.seedKeynode('connector_peer', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, ws2, peerAddr);
  const peerPairAddr = mem.emitExternalCreateEdge(ScType.ConstPermPosArc, n1Addr, peerAddr);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 1);
  assert.ok(
    !deltas[0]!.created.some((el) => el.scAddr === ws2),
    'Workspace itself must NEVER be hydrated as canvas node',
  );
  const createdPeer = deltas[0]!.created.find((el) => el.scAddr === peerAddr);
  const createdPair = deltas[0]!.created.find((el) => el.scAddr === peerPairAddr);
  assert.ok(createdPeer !== undefined && createdPeer.kind === 'node');
  assert.ok(
    createdPair !== undefined &&
      createdPair.kind === 'pair' &&
      createdPair.beginId === n1.id &&
      createdPair.endId === createdPeer.id,
    'watchElementConnectors must hydrate both peer node and connecting pair',
  );

  // M3: external nrel_main_idtf attachment with watchElementConnectors: true MUST fold into mainIdtfs (0 raw link/pair created!)
  const nrelMain = mem.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
  const langRu = mem.seedKeynode('lang_ru', ScType.ConstNodeClass);
  const foldedLink = mem.seedLink(ScType.ConstNodeLink, 'Свёрнутый заголовок', 'string');
  const foldedArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, n1Addr, foldedLink);
  mem.seedEdge(ScType.ConstPermPosArc, nrelMain, foldedArc);
  mem.seedEdge(ScType.ConstPermPosArc, langRu, foldedLink);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 2);
  assert.equal(
    deltas[1]!.created.length,
    0,
    'M3: nrel_main_idtf link & CommonArc must NOT leak as raw canvas elements',
  );
  const foldedUpdated = deltas[1]!.updated.find((el) => el.id === n1.id);
  assert.equal(foldedUpdated?.mainIdtfs['lang_ru'], 'Свёрнутый заголовок');

  // M3 complement: a REAL domain ConstCommonArc n1 => domainLink (without nrel_main_idtf/nrel_system_identifier) IS still hydrated!
  const domainLink = mem.seedLink(ScType.ConstNodeLink, 'Domain note', 'string');
  const domainArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, n1Addr, domainLink);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 3);
  assert.ok(deltas[2]!.created.some((el) => el.scAddr === domainLink && el.content?.data === 'Domain note'));
  assert.ok(deltas[2]!.created.some((el) => el.scAddr === domainArc && el.kind === 'pair'));

  // 3. Offline deletion of contour c1 + workspace recreation during transient drop
  mem.simulateNetworkDrop();
  await mem.deleteElements([c1Addr, ws2]);
  const newWs2 = mem.seedKeynode('ws_race_2', ScType.ConstNodeStructure);
  await scheduler.advanceBy(250);
  await flushMicrotasks(24);
  await engine.whenReady();

  assert.equal(
    engine.workspaceAddr,
    newWs2,
    'Reconnect must detect dead workspaceAddr and re-watch recreated workspace',
  );
  const offlineDelta = deltas[deltas.length - 1]!;
  assert.deepEqual(offlineDelta.deletedIds, [c1.id]);
  const detachedChild = offlineDelta.updated.find((el) => el.id === n1.id);
  assert.ok(
    detachedChild !== undefined && detachedChild.parentId === '0',
    'Surviving child must detach from deleted contour',
  );

  const postRecreateNode = mem.seedKeynode('after_ws_recreate', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, newWs2, postRecreateNode);
  await advanceAndSettle(scheduler, 200, engine);
  assert.ok(deltas[deltas.length - 1]!.created.some((el) => el.scAddr === postRecreateNode));

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression C1 (empty contour promotion) & M7 (workspace + contour membership puts node inside contour)', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const a = createHarness({ mem, scheduler });
  const b = createHarness({ mem, scheduler });
  const docA = createDocument();
  const ctrlA = new EditorController(docA);
  const ctrlB = new EditorController(createDocument());

  const deltasB: ScMemoryDelta[] = [];
  b.engine.subscribeDelta((d) => {
    deltasB.push(d);
    const res = ctrlB.applyExternalDelta(d, { recordInHistory: false });
    assert.deepEqual(res.warnings, [], `Unexpected B warnings: ${res.warnings.join('; ')}`);
  });

  await a.engine.connect('ws://127.0.0.1:8090');
  await b.engine.connect('ws://127.0.0.1:8090');

  // 1. Client A pushes an EMPTY contour `cEmpty`, a top-level node `nMove`, a peer `nPeer`, and a pair `cEmpty -> nPeer`.
  const cEmpty = createContour(docA, {
    points: [
      { x: 0, y: 0 },
      { x: 160, y: 0 },
      { x: 160, y: 120 },
      { x: 0, y: 120 },
    ],
    systemIdtf: 'empty_contour_c1',
  });
  const nMove = createNode(docA, { scType: ScType.ConstNode.value, systemIdtf: 'node_to_move_c1' });
  const nPeer = createNode(docA, { scType: ScType.ConstNode.value, systemIdtf: 'peer_of_empty_c1' });
  const pOnEmpty = createPair(docA, { scType: ScType.ConstCommonArc.value, beginId: cEmpty.id, endId: nPeer.id });

  const rep0 = await a.engine.pushProjection(projectDocumentSemantics(docA));
  ctrlA.bindScAddrs(rep0.assignedAddrs);
  const cEmptyAddr = rep0.assignedAddrs.get(cEmpty.id)!;
  const nMoveAddr = rep0.assignedAddrs.get(nMove.id)!;
  const pOnEmptyAddr = rep0.assignedAddrs.get(pOnEmpty.id)!;
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  const docB = ctrlB.getDocument();
  assert.deepEqual(validateDocument(docB), []);
  assert.equal(projectDocumentSemantics(docB).elements.size, 4);

  // 2. Client A moves `nMove` INSIDE `cEmpty` -> GraphPusher adds `cEmpty -> nMove` and deletes `ws -> nMove`!
  //    Client B MUST promote `cEmpty` from `node` to `contour`, keep `nMove` alive inside `cEmpty`, AND preserve `pOnEmpty`!
  const prevProjA = projectDocumentSemantics(docA);
  nMove.parentId = cEmpty.id;
  const nextProjA = projectDocumentSemantics(docA);
  await a.engine.applyDelta(computeSemanticDelta(prevProjA, nextProjA, { ignoreScAddr: true }), {
    projection: nextProjA,
    previousProjection: prevProjA,
  });
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  assert.deepEqual(validateDocument(docB), []);
  const projB = projectDocumentSemantics(docB);
  const bEmpty = [...projB.elements.values()].find((e) => e.scAddr === cEmptyAddr)!;
  const bMove = [...projB.elements.values()].find((e) => e.scAddr === nMoveAddr)!;
  const bPair = [...projB.elements.values()].find((e) => e.scAddr === pOnEmptyAddr)!;
  assert.ok(bEmpty !== undefined && bEmpty.kind === 'contour', 'C1: empty ConstNodeStructure must promote to contour');
  assert.ok(
    bMove !== undefined && bMove.parentId === bEmpty.id,
    'C1: moved node must stay alive inside promoted contour',
  );
  assert.deepEqual(bMove.memberContourIds, [bEmpty.id]);
  assert.ok(
    bPair !== undefined && bPair.kind === 'pair' && bPair.beginId === bEmpty.id,
    'C1: incident pair on promoted contour must survive kind-flip',
  );

  // 3. M7: External agent adds `cEmpty -> nPeer` AND a second contour `cSecond -> nPeer` while `ws -> nPeer` stays alive!
  //    `nPeer` MUST move visually inside `cEmpty` (`parentId = bEmpty.id`) and list both contours in `memberContourIds`.
  const nPeerAddr = rep0.assignedAddrs.get(nPeer.id)!;
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, cEmptyAddr, nPeerAddr);
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  const bPeerAfter1 = [...projectDocumentSemantics(docB).elements.values()].find((e) => e.scAddr === nPeerAddr)!;
  assert.equal(bPeerAfter1.parentId, bEmpty.id, 'M7: node with live workspace arc must enter contour cEmpty');
  assert.deepEqual(bPeerAfter1.memberContourIds, [bEmpty.id]);

  // Add second contour `cSecond` containing `nPeer` -> canonical `parentId` stays `bEmpty.id`, both in `memberContourIds`!
  const cSecondAddr = mem.seedKeynode('second_contour_m7', ScType.ConstNodeStructure);
  mem.seedEdge(ScType.ConstPermPosArc, cSecondAddr, nPeerAddr);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, cSecondAddr);
  await advanceAndSettle(scheduler, 250, a.engine, b.engine);

  assert.deepEqual(validateDocument(docB), []);
  const projB2 = projectDocumentSemantics(docB);
  const bSecond = [...projB2.elements.values()].find((e) => e.scAddr === cSecondAddr)!;
  const bPeerAfter2 = [...projB2.elements.values()].find((e) => e.scAddr === nPeerAddr)!;
  assert.equal(bSecond.kind, 'contour');
  assert.equal(bPeerAfter2.parentId, bEmpty.id);
  assert.deepEqual(bPeerAfter2.memberContourIds, [bEmpty.id, bSecond.id].sort());

  assert.equal(a.errors.length, 0);
  assert.equal(b.errors.length, 0);
  await a.engine.dispose();
  await b.engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression C2 (aux_link BeforeEraseElement + recycle) & M9 (nrel_system_identifier live edit/delete + keynode cache invalidation)', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');

  // Push a normal `kind: 'node'` with BOTH `systemIdtf` and `mainIdtfs`
  const doc = createDocument();
  const n1 = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_c2_m9_orig',
    mainIdtfs: { lang_ru: 'Исходный узел' },
  });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  const n1Addr = rep.assignedAddrs.get(n1.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  // Warm KeynodeCache with `concept_c2_m9_orig`
  assert.equal(await engine.keynodes.findKeynode('concept_c2_m9_orig'), n1Addr);
  assert.equal(engine.keynodes.getCached('concept_c2_m9_orig'), n1Addr);

  // 1. C2: Externally delete the `nrel_main_idtf` link of normal node `n1` -> MUST clear mainIdtfs AND ledger aux entry!
  const mainRec = engine.ledger.getMainIdtfRecord(n1.id, 'lang_ru')!;
  assert.ok(mainRec !== undefined && mainRec.linkAddr > 0);
  const oldMainLinkAddr = mainRec.linkAddr;
  assert.equal(engine.ledger.isAuxAddr(oldMainLinkAddr), true);

  mem.emitExternalDelete([oldMainLinkAddr]);
  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 1, 'C2: external deletion of aux mainIdtf link must emit update delta');
  const afterMainDel = deltas[0]!.updated.find((e) => e.id === n1.id);
  assert.ok(afterMainDel !== undefined);
  assert.deepEqual(afterMainDel.mainIdtfs, {});
  assert.equal(engine.ledger.isAuxAddr(oldMainLinkAddr), false, 'C2: deleted aux linkAddr must be cleared from ledger');

  // Immediately allocate a new node recycling `oldMainLinkAddr` and attach to workspace -> MUST NOT be swallowed!
  let recycledAddr = 0;
  for (let i = 0; i < 16 && recycledAddr !== oldMainLinkAddr; i++) {
    recycledAddr = mem.seedNode(ScType.ConstNode);
  }
  assert.equal(recycledAddr, oldMainLinkAddr);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, recycledAddr);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 2, 'C2: new node on recycled aux_link ScAddr must NOT be swallowed');
  assert.ok(deltas[1]!.created.some((e) => e.scAddr === recycledAddr));

  // 2. M9: Externally edit `nrel_system_identifier` link content -> MUST update systemIdtf & invalidate old keynode cache!
  const sysRec = engine.ledger.getSystemIdtfRecord(n1.id)!;
  assert.ok(sysRec !== undefined && sysRec.linkAddr > 0);
  mem.emitExternalSetLinkContent(sysRec.linkAddr, 'concept_c2_m9_renamed', 'string');
  await advanceAndSettle(scheduler, 200, engine);

  assert.equal(deltas.length, 3, 'M9: external edit of system_idtf link must emit update delta');
  assert.equal(deltas[2]!.updated.find((e) => e.id === n1.id)?.systemIdtf, 'concept_c2_m9_renamed');
  assert.equal(
    engine.keynodes.getCached('concept_c2_m9_orig'),
    undefined,
    'M9: stale systemIdtf must be invalidated from KeynodeCache',
  );

  // 3. M9 + C2: Externally DELETE `nrel_system_identifier` link -> clears systemIdtf & ledger record!
  mem.emitExternalDelete([sysRec.linkAddr]);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 4, 'M9: external delete of system_idtf link must emit update delta');
  assert.equal(deltas[3]!.updated.find((e) => e.id === n1.id)?.systemIdtf, '');
  assert.equal(engine.ledger.getSystemIdtfRecord(n1.id), undefined);
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression C3: same-batch BeforeEraseElement + LIFO ScAddr recycle (node -> pair) works cleanly for both local and sc_* IDs', async () => {
  const { mem, scheduler, engine, errors } = createHarness();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  const doc = createDocument();
  const ctrl = new EditorController(doc);
  const aNode = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c3_src' });
  const bNode = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c3_trg' });
  const victimLocal = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c3_victim_local' });

  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => {
    deltas.push(d);
    const res = ctrl.applyExternalDelta(d, { recordInHistory: false });
    assert.deepEqual(res.warnings, [], `C3: applyExternalDelta warnings: ${res.warnings.join('; ')}`);
  });

  await engine.connect('ws://127.0.0.1:8090');
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  ctrl.bindScAddrs(rep.assignedAddrs);
  const aAddr = rep.assignedAddrs.get(aNode.id)!;
  const bAddr = rep.assignedAddrs.get(bNode.id)!;
  const victimAddr = rep.assignedAddrs.get(victimLocal.id)!;
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(deltas.length, 0);

  // Case 1: Local user-created ID (`victimLocal.id === '3'`): erase node + LIFO recycle exact addr into a PAIR in same 120ms batch!
  mem.emitExternalDelete([victimAddr]);
  // In MockScMemory, deleting victimAddr cascades its wsArc (pushed last) then victimAddr; allocate until victimAddr is reused as edge!
  let recycledPairAddr = 0;
  for (let i = 0; i < 8 && recycledPairAddr !== victimAddr; i++) {
    recycledPairAddr = mem.seedEdge(ScType.ConstPermPosArc, aAddr, bAddr);
  }
  assert.equal(recycledPairAddr, victimAddr, 'LIFO free-list must recycle victimAddr into the new pair');
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, recycledPairAddr);
  await advanceAndSettle(scheduler, 200, engine);

  assert.deepEqual(validateDocument(doc), []);
  assert.equal(doc.elements.has(victimLocal.id), false, 'C3: old dead node must be deleted');
  const createdPair = [...doc.elements.values()].find((el) => el.scAddr === recycledPairAddr);
  assert.ok(
    createdPair !== undefined &&
      createdPair.kind === 'pair' &&
      createdPair.beginId === aNode.id &&
      createdPair.endId === bNode.id,
    'C3: recycled pair must be created cleanly with zero kind mismatch',
  );

  // Case 2: Pulled `sc_*` ID (`createdPair.id === 'sc_...'`): erase pair + LIFO recycle exact addr back into a NODE in same batch!
  const pairIdBefore = createdPair.id;
  mem.emitExternalDelete([recycledPairAddr]);
  let recycledNodeAddr = 0;
  for (let i = 0; i < 8 && recycledNodeAddr !== recycledPairAddr; i++) {
    recycledNodeAddr = mem.seedNode(ScType.ConstNodeClass);
  }
  assert.equal(recycledNodeAddr, recycledPairAddr);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, recycledNodeAddr);
  await advanceAndSettle(scheduler, 200, engine);

  assert.deepEqual(validateDocument(doc), []);
  const replacedNode = [...doc.elements.values()].find((el) => el.scAddr === recycledNodeAddr);
  assert.ok(
    replacedNode !== undefined && replacedNode.kind === 'node' && replacedNode.scType === ScType.ConstNodeClass.value,
    `C3: recycled sc_* id (${pairIdBefore}) must cleanly flip pair -> node`,
  );
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression C4 + O1 + O3 + m1 + m2: EchoSuppressor 2000-connector batch, O(1) overflow prune throttle, head-queue overflow, same-mutation recycle, and retired snapshot cleanup', async () => {
  const scheduler = new FakeScheduler();
  const echo = new EchoSuppressor({ scheduler });

  // 1. C4: Default maxSignatures MUST handle >= 2000 connectors (8000 signatures) with 0 leaked own echoes!
  const connectors = Array.from({ length: 2_000 }, (_, i) => ({
    connectorAddr: 10_000 + i,
    srcAddr: 1,
    trgAddr: 20_000 + i,
    scType: ScType.ConstPermPosArc.value,
  }));
  const tok = echo.beginMutation();
  for (const c of connectors) {
    echo.processIncoming(makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, c.srcAddr, c.connectorAddr, c.trgAddr));
  }
  echo.registerCreatedConnectors(connectors);
  const leaked = echo.endMutation(tok);
  assert.equal(leaked.length, 0, 'C4: 2000-connector batch must leak 0 own echoes on default EchoSuppressor');

  // 2. O1: At overflow on same tick, pruneExpired() MUST be throttled to <= 1 call per tick (not O(N * maxSignatures)!)
  const smallEcho = new EchoSuppressor({ maxSignatures: 128, scheduler });
  let pruneCalls = 0;
  const origPrune = smallEcho.pruneExpired.bind(smallEcho);
  smallEcho.pruneExpired = () => {
    pruneCalls++;
    return origPrune();
  };
  const overflowAddrs = Array.from({ length: 2_000 }, (_, i) => 100 + i);
  smallEcho.registerUpdatedLinkAddrs(overflowAddrs);
  assert.equal(smallEcho.getStats().exactSignatureCount, 128);
  assert.equal(pruneCalls, 1, 'O1: pruneExpired must run at most once per clock tick during overflow');
  await scheduler.advanceBy(1);
  smallEcho.registerUpdatedLinkAddrs([99_001, 99_002, 99_003]);
  assert.equal(pruneCalls, 2, 'O1: pruneExpired runs again once clock advances');

  // 3. m1: Same-mutation delete(55) -> local create recycles 55 (own AfterGenerate* staged) -> external erase(55) staged AFTER!
  const m1Echo = new EchoSuppressor({ scheduler });
  const tM1 = m1Echo.beginMutation();
  m1Echo.registerDeletedAddrs([55]);
  m1Echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseOutgoingArc, 10, 101, 55));
  m1Echo.registerCreatedConnectors([
    { connectorAddr: 102, srcAddr: 10, trgAddr: 55, scType: ScType.ConstPermPosArc.value },
  ]);
  m1Echo.processIncoming(makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, 10, 102, 55));
  // External agent erases recycled 55 BEFORE endMutation() runs!
  m1Echo.processIncoming(makeEvent(SC_EVENT_TYPE.BeforeEraseOutgoingArc, 10, 102, 55));
  const releasedM1 = m1Echo.endMutation(tM1);
  assert.equal(releasedM1.length, 1, 'm1: external erase after same-mutation local recycle must NOT be swallowed');
  assert.equal(releasedM1[0]!.connectorAddr, 102);
  assert.equal(releasedM1[0]!.eventType, SC_EVENT_TYPE.BeforeEraseOutgoingArc);

  // 4. O3 + Anti-Fake Rule 2: cross default EventBridge.maxPendingEvents (4096) with 4120 events + clampBridgeInt NaN/Infinity/>2^31-1
  const { mem, engine } = createHarness({
    scheduler,
    eventBatchDelayMs: Number.NaN,
    eventMaxBatchWaitMs: Number.POSITIVE_INFINITY,
  });
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  await engine.connect('ws://127.0.0.1:8090');
  const burst: ObservedScEvent[] = [];
  for (let i = 0; i < 4_120; i++) {
    burst.push(makeEvent(SC_EVENT_TYPE.AfterGenerateOutgoingArc, wsAddr, 50_000 + i, 60_000 + i, 0));
  }
  engine.eventBridge.enqueueReleasedEvents(burst);
  assert.equal(engine.eventBridge.pendingEventCount, 4_096, 'O3/Rule 2: pendingEvents must clamp at default 4096');

  // 5. m2: Retiring a subscription while staged events exist preserves retired snapshot, then all-echo endMutation prunes it to 0!
  await engine.flushPendingEvents();
  const sM2 = mem.seedKeynode('m2_retired_struct', ScType.ConstNodeStructure);
  await engine.watchStructure(sM2);
  const m2Tok = engine.echoSuppressor.beginMutation();
  const m2Node = mem.seedNode(ScType.ConstNode);
  const m2Arc = mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, m2Node);
  engine.echoSuppressor.registerCreatedConnectors([
    { connectorAddr: m2Arc, srcAddr: wsAddr, trgAddr: m2Node, scType: ScType.ConstPermPosArc.value },
  ]);
  assert.ok(engine.echoSuppressor.getStats().stagedCount > 0, 'm2 setup: echo event must be staged');
  await engine.unwatchStructure(sM2);
  assert.equal(
    engine.eventBridge.retiredSubscriptionCount,
    3,
    'm2 setup: retired snapshots must be retained while staged events exist',
  );
  const releasedM2 = engine.echoSuppressor.endMutation(m2Tok);
  assert.equal(releasedM2.length, 0, 'm2: staged event was our own echo');
  engine.eventBridge.pruneRetiredSubscriptionsIfIdle();
  assert.equal(
    engine.eventBridge.retiredSubscriptionCount,
    0,
    'm2: retiredSubSnapshotByEventId must be pruned to 0 immediately once idle',
  );

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression C5 (double drop 0 leaks), M5 (checkElements error restores watches), and M10 (dead/recycled extraWatchedStructures & workspace pruned)', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const extraStruct = mem.seedKeynode('extra_struct_m10', ScType.ConstNodeStructure);

  let holdNextCheckElements = false;
  let failNextDestroyEvents = false;
  const heldChecks: Array<() => void> = [];
  const errors: ScServerError[] = [];
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory({
      onSocket: (ws) => {
        const origOnSend = ws.onSend;
        ws.onSend = (raw, frame, sock) => {
          if (holdNextCheckElements && !failNextDestroyEvents && frame.type === 'check_elements') {
            holdNextCheckElements = false;
            heldChecks.push(() => origOnSend?.(raw, frame, sock));
            return;
          }
          if (
            failNextDestroyEvents &&
            frame.type === 'events' &&
            typeof frame.payload === 'object' &&
            frame.payload !== null &&
            'delete' in frame.payload
          ) {
            failNextDestroyEvents = false;
            sock.simulateJsonMessage({
              id: frame.id,
              status: 0,
              event: 0,
              payload: null,
              errors: 'Simulated transient destroyEvents failure on Drop 1',
            });
            return;
          }
          origOnSend?.(raw, frame, sock);
        };
      },
    }),
    scheduler,
    transportOptions: {
      reconnectBaseDelayMs: 200,
      reconnectMaxDelayMs: 800,
      reconnectJitterRatio: 0,
      handshakeTimeoutMs: 500,
      requestTimeoutMs: 2_000,
    },
    onProtocolError: (e) => errors.push(e),
  });
  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));

  await engine.connect('ws://127.0.0.1:8090');
  await engine.watchStructure(extraStruct);
  const initialSubs = engine.eventBridge.activeSubscriptionCount;
  assert.equal(initialSubs, 6, '3 workspace + 3 extraStruct subscriptions');

  // 1. C5: Double drop BEFORE first reconnect reconciliation finishes (with Drop 1 destroyEvents failing & check_elements paused mid-flight!)
  failNextDestroyEvents = true;
  holdNextCheckElements = true;
  mem.simulateNetworkDrop();
  await scheduler.advanceBy(250);
  await flushMicrotasks(24);
  assert.equal(heldChecks.length, 1, 'C5: Drop 1 reconnect must genuinely pause mid-flight on check_elements');
  assert.equal(failNextDestroyEvents, false, 'C5: Drop 1 destroyEvents failure must have fired and restored stale IDs');

  // Drop 2 while Drop 1's reconnect reconciliation is genuinely paused mid-flight!
  mem.simulateNetworkDrop();
  heldChecks.shift()!();
  await scheduler.advanceBy(250);
  await flushMicrotasks(32);
  await engine.whenReady();

  assert.equal(engine.status, 'connected');
  assert.equal(
    mem.activeEvents.size,
    initialSubs,
    'C5: double drop must clean up ALL stale subscriptions from both drops',
  );

  // 2. M5: Inject transient error on `checkElements` during reconnect -> error reported AND watches MUST still be restored!
  const origCheck = engine.client.checkElements.bind(engine.client);
  let failOnce = true;
  engine.client.checkElements = async (addrs, opts) => {
    if (failOnce) {
      failOnce = false;
      throw new ScServerError('TRANSPORT_TIMEOUT', 'Simulated transient checkElements timeout');
    }
    return origCheck(addrs, opts);
  };
  const errBeforeM5 = errors.length;
  mem.simulateNetworkDrop();
  await scheduler.advanceBy(250);
  await flushMicrotasks(32);
  await engine.whenReady();
  engine.client.checkElements = origCheck;

  assert.ok(errors.length > errBeforeM5, 'M5: transient reconnect checkElements error must be reported');
  assert.equal(
    engine.eventBridge.activeSubscriptionCount,
    initialSubs,
    'M5: watches must be restored even after transient checkElements failure',
  );
  assert.equal(
    mem.activeEvents.size,
    initialSubs,
    'M5: pre-drop stale subscriptions must also be cleaned up in fallback',
  );
  const liveAfterM5 = mem.seedKeynode('live_after_m5', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, liveAfterM5);
  await advanceAndSettle(scheduler, 200, engine);
  assert.ok(deltas.some((d) => d.created.some((e) => e.scAddr === liveAfterM5)));

  // 3. M10: Offline deletion of `extraStruct` + immediate LIFO recycle as plain `ConstNode` -> MUST be pruned on reconnect!
  const subsBeforeRecycle = engine.eventBridge.activeSubscriptionCount;
  mem.simulateNetworkDrop();
  await mem.deleteElements([extraStruct]);
  let recycledAsPlain = 0;
  for (let i = 0; i < 8 && recycledAsPlain !== extraStruct; i++) {
    recycledAsPlain = mem.seedNode(ScType.ConstNode);
  }
  assert.equal(recycledAsPlain, extraStruct);
  await scheduler.advanceBy(250);
  await flushMicrotasks(32);
  await engine.whenReady();
  assert.equal(
    engine.eventBridge.activeSubscriptionCount,
    subsBeforeRecycle - 3,
    'M10: extraStruct recycled into plain ConstNode while offline MUST be pruned on reconnect',
  );

  // Also verify offline deletion of `workspaceAddr` recycled into plain `ConstNode` triggers workspace refresh!
  mem.simulateNetworkDrop();
  await mem.deleteElements([wsAddr]);
  let recycledWsAsPlain = 0;
  for (let i = 0; i < 8 && recycledWsAsPlain !== wsAddr; i++) {
    recycledWsAsPlain = mem.seedNode(ScType.ConstNode);
  }
  assert.equal(recycledWsAsPlain, wsAddr);
  const freshWsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  assert.notEqual(freshWsAddr, wsAddr);
  await scheduler.advanceBy(250);
  await flushMicrotasks(32);
  await engine.whenReady();
  assert.equal(
    engine.workspaceAddr,
    freshWsAddr,
    'M10/C8: workspaceAddr recycled into plain ConstNode while offline must re-resolve to fresh workspace',
  );

  // Also test offline deletion when NOT recycled (dead addr): use another extra struct
  const deadExtra = mem.seedKeynode('dead_extra_m10', ScType.ConstNodeStructure);
  await engine.watchStructure(deadExtra);
  const subsWithDeadExtra = engine.eventBridge.activeSubscriptionCount;
  mem.simulateNetworkDrop();
  await mem.deleteElements([deadExtra]);
  await scheduler.advanceBy(250);
  await flushMicrotasks(32);
  await engine.whenReady();
  assert.equal(
    engine.eventBridge.activeSubscriptionCount,
    subsWithDeadExtra - 3,
    'M10: dead extraWatchedStructures must be pruned on reconnect',
  );

  // Live deletion of `liveExtra` (C8 + M10) also prunes it immediately!
  const liveExtra = mem.seedKeynode('live_extra_m10', ScType.ConstNodeStructure);
  await engine.watchStructure(liveExtra);
  const subsWithLiveExtra = engine.eventBridge.activeSubscriptionCount;
  mem.emitExternalDelete([liveExtra]);
  await advanceAndSettle(scheduler, 200, engine);
  await engine.whenReady();
  assert.equal(
    engine.eventBridge.activeSubscriptionCount,
    subsWithLiveExtra - 3,
    'M10/C8: live-erased extraWatchedStructures must be pruned immediately',
  );

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0, 'C5: 0 leaked server subscriptions after dispose');
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression C6 (pullStructure numericAddr), C7 (failed endpoint switch), C8 (live workspace erase), and M1 (concurrent connect dedup)', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const otherStruct = mem.seedKeynode('other_struct_c6', ScType.ConstNodeStructure);
  const otherItem = mem.seedKeynode('other_item_c6', ScType.ConstNode);
  mem.seedEdge(ScType.ConstPermPosArc, otherStruct, otherItem);

  let holdPrefetch = false;
  const heldPrefetch: Array<() => void> = [];
  let failUrl2 = false;

  const baseFactory = mem.createWebSocketFactory({
    onSocket: (ws) => {
      const origOnSend = ws.onSend;
      ws.onSend = (raw, frame, sock) => {
        if (holdPrefetch && frame.type === 'keynodes' && Array.isArray(frame.payload) && frame.payload.length > 1) {
          holdPrefetch = false;
          heldPrefetch.push(() => origOnSend?.(raw, frame, sock));
          return;
        }
        origOnSend?.(raw, frame, sock);
      };
    },
  });

  const errors: ScServerError[] = [];
  const resets: ScSessionResetEvent[] = [];
  const engine = new OstisSyncEngine({
    webSocketFactory: (url) => {
      if (url === 'ws://127.0.0.1:8092' && failUrl2) {
        const ws = baseFactory(url);
        ws.send = () => {
          ws.close(1006, 'Simulated unreachable endpoint');
        };
        return ws;
      }
      return baseFactory(url);
    },
    scheduler,
    onProtocolError: (e) => errors.push(e),
  });
  engine.subscribeSessionReset((e) => resets.push(e));

  // 1. M1: Concurrent connect(sameUrl) while prefetchCoreKeynodes is in-flight MUST deduplicate cleanly!
  holdPrefetch = true;
  const c1 = engine.connect('ws://127.0.0.1:8090');
  await flushMicrotasks(12);
  assert.equal(heldPrefetch.length, 1);
  // Second concurrent connect(sameUrl) must wait for c1 instead of aborting or returning early with null workspaceAddr!
  const c2 = engine.connect('ws://127.0.0.1:8090');
  let c2SettledEarly = false;
  void c2.then(() => {
    c2SettledEarly = true;
  });
  await flushMicrotasks(8);
  assert.equal(c2SettledEarly, false, 'M1: second connect(sameUrl) must NOT resolve before prefetch/workspace ready');
  heldPrefetch.shift()!();
  await Promise.all([c1, c2]);
  assert.equal(engine.workspaceAddr, wsAddr, 'M1: both concurrent connect() callers must observe ready workspaceAddr');
  assert.ok(engine.keynodes.size > 0);

  // 2. C6: pullStructure(numericAddr, { watch: false }) must NOT hijack workspaceAddr, add watches, or write fake workspace ledger arcs!
  const subsBeforeC6 = engine.eventBridge.activeSubscriptionCount;
  const c6Deltas: ScMemoryDelta[] = [];
  const unsubC6 = engine.subscribeDelta((d) => c6Deltas.push(d));
  const pulledOther = await engine.pullStructure(otherStruct, { watch: false });
  assert.equal(engine.workspaceAddr, wsAddr, 'C6: pullStructure(numericAddr) must NOT overwrite workspaceAddr');
  assert.equal(
    engine.eventBridge.activeSubscriptionCount,
    subsBeforeC6,
    'C6: pullStructure(..., { watch: false }) must NOT add subscriptions for otherStruct',
  );
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, otherStruct, mem.seedNode(ScType.ConstNode));
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(c6Deltas.length, 0, 'C6: watch: false must NOT deliver live events for otherStruct');
  unsubC6();
  const pulledItemId = [...pulledOther.projection.elements.values()].find((e) => e.scAddr === otherItem)!.id;
  assert.equal(
    engine.ledger.getWorkspaceMembershipArc('ostis_studio_workspace', pulledItemId),
    undefined,
    'C6: pullStructure(otherAddr) must NOT record fake workspaceMembershipArc in ledger',
  );

  // 3. C8: Live external deletion of workspace node MUST clear workspaceAddr, invalidate KeynodeCache, and drop dead subs!
  assert.equal(engine.keynodes.getCached('ostis_studio_workspace'), wsAddr);
  mem.emitExternalDelete([wsAddr]);
  await advanceAndSettle(scheduler, 200, engine);
  await engine.whenReady();
  assert.equal(engine.workspaceAddr, null, 'C8: live deletion of workspace must reset engine.workspaceAddr to null');
  assert.equal(
    engine.keynodes.getCached('ostis_studio_workspace'),
    undefined,
    'C8: live deletion of workspace must invalidate cached workspace keynode',
  );

  // Recreate workspace externally and push -> engine binds to NEW workspaceAddr cleanly!
  const newWsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const doc = createDocument();
  const nAfterC8 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'after_c8_recreate' });
  const rep = await engine.pushProjection(projectDocumentSemantics(doc));
  assert.ok((rep.assignedAddrs.get(nAfterC8.id) ?? 0) > 0);
  assert.equal(engine.workspaceAddr, newWsAddr);

  // 4. C7: Failed endpoint switch url1 -> url2 (fail) -> url2 (retry ok) MUST emit endpoint_changed with tracked IDs!
  failUrl2 = true;
  await assert.rejects(
    () => engine.connect('ws://127.0.0.1:8092'),
    (err: unknown) =>
      err instanceof ScServerError && (err.code === 'TRANSPORT_CLOSED' || err.code === 'HANDSHAKE_FAILED'),
  );
  failUrl2 = false;
  await engine.connect('ws://127.0.0.1:8092');
  assert.equal(resets.length, 1, 'C7: failed endpoint switch must still emit endpoint_changed reset');
  assert.equal(resets[0]!.reason, 'endpoint_changed');
  assert.ok(resets[0]!.clearedElementIds.includes(nAfterC8.id));

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Regression M4 (non-membership ws arc), M6 (reconcile abort), M8 (destroyEvents retry), O2 (batched createEvents RTTs + fallback), and Rule 3/4 checks', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  let eventCreateFrames = 0;
  let failNextDestroyEvents = false;
  let failNextBatchEventCreate = false;

  const errors: ScServerError[] = [];
  const engine = new OstisSyncEngine({
    webSocketFactory: mem.createWebSocketFactory({
      onSocket: (ws) => {
        const origOnSend = ws.onSend;
        ws.onSend = (raw, frame, sock) => {
          if (frame.type === 'events' && typeof frame.payload === 'object' && frame.payload !== null) {
            const payload = frame.payload as { create?: unknown[]; delete?: number[] };
            if (Array.isArray(payload.create)) {
              eventCreateFrames++;
              if (failNextBatchEventCreate && payload.create.length > 1) {
                failNextBatchEventCreate = false;
                sock.simulateJsonMessage({
                  id: frame.id,
                  status: 0,
                  event: 0,
                  payload: null,
                  errors: 'Simulated batch events.create failure',
                });
                return;
              }
            }
            if (Array.isArray(payload.delete) && failNextDestroyEvents) {
              failNextDestroyEvents = false;
              sock.simulateJsonMessage({
                id: frame.id,
                status: 0,
                event: 0,
                payload: null,
                errors: 'Simulated transient events.delete failure',
              });
              return;
            }
          }
          origOnSend?.(raw, frame, sock);
        };
      },
    }),
    scheduler,
    onProtocolError: (e) => errors.push(e),
  });

  // Rule 4: Throwing sessionReset & error listeners must NOT break subsequent listeners
  const observedResets: ScSessionResetEvent[] = [];
  const observedErrors: ScServerError[] = [];
  engine.subscribeSessionReset(() => {
    throw new Error('boom sessionReset listener');
  });
  engine.subscribeSessionReset((e) => observedResets.push(e));
  engine.subscribeError(() => {
    throw new Error('boom error listener');
  });
  engine.subscribeError((e) => observedErrors.push(e));

  const deltas: ScMemoryDelta[] = [];
  engine.subscribeDelta((d) => deltas.push(d));
  await engine.connect('ws://127.0.0.1:8090');

  // 1. M4: Pull node via pullNeighborhood (no workspaceMembershipArc in ledger), then create & erase non-membership `ws => node` -> MUST NOT delete!
  const nbNode = mem.seedKeynode('m4_neighborhood_node', ScType.ConstNode);
  await engine.pullNeighborhood(nbNode);
  const nonMemberArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, wsAddr, nbNode);
  mem.emitExternalDelete([nonMemberArc]);
  await advanceAndSettle(scheduler, 200, engine);
  assert.equal(
    deltas.length,
    0,
    'M4: erasing non-membership ConstCommonArc from workspace must NOT delete tracked node',
  );

  // 2. O2: Push 60 nodes with mainIdtfs (120+ subscriptions) -> MUST create in <= 4 wire RTTs (NOT 120+)!
  const doc60 = createDocument();
  for (let i = 0; i < 60; i++) {
    createNode(doc60, {
      scType: ScType.ConstNode.value,
      mainIdtfs: { lang_ru: `Узел_${i}` },
    });
  }
  eventCreateFrames = 0;
  await engine.pushProjection(projectDocumentSemantics(doc60));
  assert.ok(
    engine.eventBridge.activeSubscriptionCount >= 180,
    `Expected >= 180 subscriptions for 60 nodes + mainIdtf aux_links, got ${engine.eventBridge.activeSubscriptionCount}`,
  );
  assert.ok(eventCreateFrames <= 6, `O2: expected batched events.create in <= 6 RTTs, got ${eventCreateFrames} RTTs`);

  // 3. O2 fallback: if batched events.create fails on a chunk, falls back cleanly to per-item createEventsSettled!
  const extraFallbackStruct = mem.seedKeynode('o2_fallback_struct', ScType.ConstNodeStructure);
  failNextBatchEventCreate = true;
  await engine.watchStructure(extraFallbackStruct);
  assert.equal(failNextBatchEventCreate, false, 'Simulated batch failure must have triggered');
  const fallbackNode = mem.seedKeynode('o2_fallback_node', ScType.ConstNode);
  mem.emitExternalCreateEdge(ScType.ConstPermPosArc, extraFallbackStruct, fallbackNode);
  await advanceAndSettle(scheduler, 200, engine);
  assert.ok(deltas.some((d) => d.created.some((e) => e.scAddr === fallbackNode)));

  // 4. M6: Rapid burst of watchStructure/unwatchStructure reconciles -> stale ones abort cleanly with 0 leaks
  const sA = mem.seedKeynode('m6_a', ScType.ConstNodeStructure);
  const sB = mem.seedKeynode('m6_b', ScType.ConstNodeStructure);
  const sC = mem.seedKeynode('m6_c', ScType.ConstNodeStructure);
  await Promise.all([
    engine.watchStructure(sA),
    engine.watchStructure(sB),
    engine.unwatchStructure(sA),
    engine.watchStructure(sC),
    engine.unwatchStructure(sB),
  ]);
  assert.equal(mem.activeEvents.size, engine.eventBridge.activeSubscriptionCount);

  // 5. M8: Transient destroyEvents error during unwatchStructure MUST retry orphaned IDs on next reconcile AND on dispose -> 0 leaks!
  failNextDestroyEvents = true;
  await engine.unwatchStructure(sC);
  assert.ok(observedErrors.length > 0, 'M8/Rule 4: isolated error listener must receive destroyEvents failure');
  assert.ok(
    mem.activeEvents.size > engine.eventBridge.activeSubscriptionCount,
    'M8 setup: orphaned IDs temporarily remain on server after failed destroyEvents',
  );
  // Next reconcileWatches retries the orphaned IDs cleanly
  await engine.reconcileWatches();
  assert.equal(
    mem.activeEvents.size,
    engine.eventBridge.activeSubscriptionCount,
    'M8: subsequent reconcileWatches must drain orphaned event IDs',
  );

  // Also verify throwing sessionReset listener isolation via server restart, THEN a second failed destroyEvents right before dispose()!
  mem.simulateServerRestart();
  await scheduler.advanceBy(2_000);
  await flushMicrotasks(32);
  await engine.whenReady();
  assert.equal(observedResets.length, 1, 'Rule 4: second sessionReset listener must run even if first throws');

  const sD = mem.seedKeynode('m8_dispose_struct', ScType.ConstNodeStructure);
  await engine.watchStructure(sD);
  failNextDestroyEvents = true;
  await engine.unwatchStructure(sD);
  assert.ok(mem.activeEvents.size > engine.eventBridge.activeSubscriptionCount);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0, 'M8: orphaned event IDs must be destroyed on dispose (0 leaks)');
  assert.equal(scheduler.pendingCount, 0);
});

test('MockScMemory parity (Rule 3) & deterministic 50-round burst LIFO node<->pair fuzzer with EditorController', async () => {
  // 1. MockScMemory Rule 3 parity: partial `content: set` failure emits BeforeChangeLinkContent on mutated prefix,
  //    and element deletion clears `activeEvents` bound to the deleted address.
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const { engine, errors } = createHarness({ mem, scheduler });
  await engine.connect('ws://127.0.0.1:8090');

  const linkOk = mem.seedLink(ScType.ConstNodeLink, 'before', 'string');
  const plainNode = mem.seedNode(ScType.ConstNode);
  const [subLinkId, subNodeId] = await engine.client.createEvents([
    { type: SC_EVENT_TYPE.BeforeChangeLinkContent, addr: linkOk },
    { type: SC_EVENT_TYPE.BeforeEraseElement, addr: plainNode },
  ]);
  const rawFrames: number[] = [];
  const unsubRaw = engine.client.subscribeEvent((f) => rawFrames.push(f.eventId));

  // Send raw multi-item content:set where item 0 succeeds and item 1 fails (non-link)
  const rawResp = await engine.transport.sendRequest('content', [
    { command: 'set', type: 'string', data: 'mutated-prefix', addr: linkOk },
    { command: 'set', type: 'string', data: 'fails-non-link', addr: plainNode },
  ]);
  assert.equal(rawResp.status, false);
  assert.ok(
    rawFrames.includes(subLinkId!),
    'Rule 3 parity: partial content:set failure must still emit BeforeChangeLinkContent for mutated prefix',
  );
  // Delete plainNode -> activeEvents entry for plainNode must be cleaned up automatically
  mem.emitExternalDelete([plainNode]);
  assert.equal(mem.activeEvents.has(subNodeId!), false, 'Rule 3 parity: deleting element must clean its activeEvents');
  unsubRaw();
  await engine.client.destroyEvents([subLinkId!]);

  // 2. Deterministic 50-round property fuzzer: burst delete + immediate LIFO recycle (node <-> pair) verified via EditorController!
  const doc = createDocument();
  const ctrl = new EditorController(doc);
  const anchor1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'fuzz_anchor_1' });
  const anchor2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'fuzz_anchor_2' });
  const rep0 = await engine.pushProjection(projectDocumentSemantics(doc));
  ctrl.bindScAddrs(rep0.assignedAddrs);
  const anchor1Addr = rep0.assignedAddrs.get(anchor1.id)!;
  const anchor2Addr = rep0.assignedAddrs.get(anchor2.id)!;
  await advanceAndSettle(scheduler, 200, engine);

  engine.subscribeDelta((delta) => {
    const res = ctrl.applyExternalDelta(delta, { recordInHistory: false });
    assert.deepEqual(res.warnings, [], `Fuzzer applyExternalDelta warnings: ${res.warnings.join('; ')}`);
  });

  // Seed initial pool of dynamic elements in workspace
  let seed = 20261220;
  const nextRand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const liveDynamic = new Map<ScAddr, 'node' | 'pair'>();
  for (let i = 0; i < 6; i++) {
    const addr = mem.seedNode(ScType.ConstNode);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, addr);
    liveDynamic.set(addr, 'node');
  }
  await advanceAndSettle(scheduler, 200, engine);

  for (let round = 0; round < 50; round++) {
    mem.eventDeliveryMode = round % 2 === 0 ? 'before-response' : 'after-response';
    const addrs = [...liveDynamic.keys()];
    const victim = addrs[nextRand() % addrs.length]!;
    const prevKind = liveDynamic.get(victim)!;
    liveDynamic.delete(victim);

    // Delete victim and immediately allocate opposite kind until victim's EXACT ScAddr is recycled from LIFO free-list!
    mem.emitExternalDelete([victim]);
    const nextKind = prevKind === 'node' ? 'pair' : 'node';
    let alloc = 0;
    for (let attempt = 0; attempt < 8 && alloc !== victim; attempt++) {
      alloc =
        nextKind === 'pair'
          ? mem.seedEdge(ScType.ConstPermPosArc, anchor1Addr, anchor2Addr)
          : mem.seedNode(ScType.ConstNodeClass);
    }
    assert.equal(alloc, victim, `Fuzzer round ${round}: expected exact LIFO recycle of addr ${victim}`);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, alloc);
    liveDynamic.set(alloc, nextKind);

    await advanceAndSettle(scheduler, 150, engine);
    assert.deepEqual(validateDocument(doc), [], `Fuzzer round ${round}: document must stay valid`);
  }

  // Final semantic convergence: every live dynamic addr matches its exact kind in EditorController's document!
  const finalByAddr = new Map<ScAddr, string>();
  for (const el of doc.elements.values()) {
    if (el.scAddr !== undefined) finalByAddr.set(el.scAddr, el.kind);
  }
  for (const [addr, expectedKind] of liveDynamic) {
    assert.equal(finalByAddr.get(addr), expectedKind, `Fuzzer final kind mismatch for addr ${addr}`);
  }
  assert.equal(errors.length, 0);

  await engine.dispose();
  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});

test('Deep review regressions: C3 nested-contour recycle & foreign-link isolation, live contour delete child survival, M2 watched_structure exactness, M3 shared mainIdtf, nested empty contours, and C8 autoWatch:false', async () => {
  const mem = new MockScMemory();
  const scheduler = new FakeScheduler();
  const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  // 1. C3 nested-contour recycle + foreign link recycle isolation
  {
    const { engine, errors } = createHarness({ mem, scheduler });
    const doc = createDocument();
    const ctrl = new EditorController(doc);
    const nVictim = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'c3_nested_victim' });
    const lVictim = createNode(doc, {
      scType: ScType.ConstNodeLink.value,
      content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'v1' },
    });
    const deltas: ScMemoryDelta[] = [];
    engine.subscribeDelta((d) => {
      deltas.push(d);
      const res = ctrl.applyExternalDelta(d, { recordInHistory: false });
      assert.deepEqual(res.warnings, []);
    });

    await engine.connect('ws://127.0.0.1:8090');
    const rep = await engine.pushProjection(projectDocumentSemantics(doc));
    ctrl.bindScAddrs(rep.assignedAddrs);
    const victimAddr = rep.assignedAddrs.get(nVictim.id)!;
    const linkVictimAddr = rep.assignedAddrs.get(lVictim.id)!;
    await advanceAndSettle(scheduler, 200, engine);

    // 1a. Delete nVictim and recycle its exact ScAddr ONLY inside a brand-new contour cNew (no direct ws -> nNew arc!)
    mem.emitExternalDelete([victimAddr]);
    let recycledInsideContour = 0;
    for (let i = 0; i < 8 && recycledInsideContour !== victimAddr; i++) {
      recycledInsideContour = mem.seedNode(ScType.ConstNodeClass);
    }
    assert.equal(recycledInsideContour, victimAddr);
    const cNewAddr = mem.seedKeynode('c3_new_parent_contour', ScType.ConstNodeStructure);
    mem.seedEdge(ScType.ConstPermPosArc, cNewAddr, recycledInsideContour);
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, cNewAddr);
    await advanceAndSettle(scheduler, 200, engine);

    assert.deepEqual(validateDocument(doc), []);
    assert.equal(doc.elements.has(nVictim.id), false, 'Old nVictim must be deleted');
    const projAfter1a = projectDocumentSemantics(doc);
    const bCNew = [...projAfter1a.elements.values()].find((e) => e.scAddr === cNewAddr);
    const bRecycled = [...projAfter1a.elements.values()].find((e) => e.scAddr === victimAddr);
    assert.ok(bCNew !== undefined && bCNew.kind === 'contour');
    assert.ok(
      bRecycled !== undefined && bRecycled.parentId === bCNew.id && bRecycled.scType === ScType.ConstNodeClass.value,
      'C3: recycled child inside newly expanded contour must NOT be dropped',
    );

    // 1b. Same-batch BeforeChangeLinkContent + BeforeEraseElement + foreign recycle outside workspace -> 0 foreign hydration / ledger pollution
    const mainIdtfsBefore = engine.ledger.getStats().mainIdtfRecords;
    mem.emitExternalSetLinkContent(linkVictimAddr, 'transient', 'string');
    mem.emitExternalDelete([linkVictimAddr]);
    let foreignRecycled = 0;
    for (let i = 0; i < 8 && foreignRecycled !== linkVictimAddr; i++) {
      foreignRecycled = mem.seedNode(ScType.ConstNode);
    }
    assert.equal(foreignRecycled, linkVictimAddr);
    mem.seedMainIdtf(foreignRecycled, 'lang_ru', 'Чужой узел агента');
    await advanceAndSettle(scheduler, 200, engine);

    assert.equal(doc.elements.has(lVictim.id), false);
    assert.equal(
      [...doc.elements.values()].some((e) => e.scAddr === foreignRecycled),
      false,
      'Foreign node recycling deleted link outside workspace must NOT appear on canvas',
    );
    assert.equal(
      engine.ledger.getStats().mainIdtfRecords,
      mainIdtfsBefore,
      'Foreign recycled node must NOT pollute AuxAddrLedger',
    );
    assert.equal(errors.length, 0);
    await engine.dispose();
  }

  // 2. Live contour deletion detaches surviving child & promotes multi-contour child cleanly on EditorController
  {
    const { engine, errors } = createHarness({ mem, scheduler });
    const doc = createDocument();
    const ctrl = new EditorController(doc);
    const c1 = createContour(doc, {
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
        { x: 0, y: 100 },
      ],
      systemIdtf: 'live_del_c1',
    });
    const c2 = createContour(doc, {
      points: [
        { x: 140, y: 0 },
        { x: 240, y: 0 },
        { x: 240, y: 100 },
        { x: 140, y: 100 },
      ],
      systemIdtf: 'live_del_c2',
    });
    const nShared = createNode(doc, { parentId: c1.id, scType: ScType.ConstNode.value, systemIdtf: 'shared_child' });
    createNode(doc, { parentId: c2.id, scType: ScType.ConstNode.value, visualAliasOfId: nShared.id });

    engine.subscribeDelta((d) => {
      const res = ctrl.applyExternalDelta(d, { recordInHistory: false });
      assert.deepEqual(res.warnings, [], `Live contour delete warnings: ${res.warnings.join('; ')}`);
    });

    await engine.connect('ws://127.0.0.1:8090');
    const rep = await engine.pushProjection(projectDocumentSemantics(doc));
    ctrl.bindScAddrs(rep.assignedAddrs);
    const c1Addr = rep.assignedAddrs.get(c1.id)!;
    await advanceAndSettle(scheduler, 200, engine);

    mem.emitExternalDelete([c1Addr]);
    await advanceAndSettle(scheduler, 200, engine);

    assert.deepEqual(validateDocument(doc), []);
    assert.equal(doc.elements.has(c1.id), false);
    const projAfter = projectDocumentSemantics(doc);
    const surviving = projAfter.elements.get(nShared.id)!;
    assert.equal(surviving.parentId, c2.id, 'Surviving multi-contour child must promote to c2 on live c1 delete');
    assert.deepEqual(surviving.memberContourIds, [c2.id]);
    assert.equal(errors.length, 0);
    await engine.dispose();
  }

  // 3. M2 exact watched_structure membership (non-membership CommonArc erase + multi-structure survival) + C8 under autoWatch:false
  {
    const { engine, errors } = createHarness({ mem, scheduler, autoWatch: false });
    const deltas: ScMemoryDelta[] = [];
    engine.subscribeDelta((d) => deltas.push(d));
    await engine.connect('ws://127.0.0.1:8090');

    const extra1 = mem.seedKeynode('m2_exact_extra_1', ScType.ConstNodeStructure);
    const extra2 = mem.seedKeynode('m2_exact_extra_2', ScType.ConstNodeStructure);
    await engine.watchStructure(extra1);
    await engine.watchStructure(extra2);

    const mNode = mem.seedKeynode('m2_dual_member', ScType.ConstNode);
    const arc1 = mem.emitExternalCreateEdge(ScType.ConstPermPosArc, extra1, mNode);
    const arc2 = mem.emitExternalCreateEdge(ScType.ConstPermPosArc, extra2, mNode);
    await advanceAndSettle(scheduler, 200, engine);
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0]!.created[0]!.scAddr, mNode);

    // Non-membership CommonArc extra1 => mNode created & erased MUST NOT delete mNode!
    const badArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, extra1, mNode);
    mem.emitExternalDelete([badArc]);
    await advanceAndSettle(scheduler, 200, engine);
    assert.equal(deltas.length, 1, 'M2: non-membership CommonArc erase on watched_structure must NOT delete member');

    // Detach from extra1 only -> mNode MUST survive because extra2 -> mNode is still live!
    mem.emitExternalDelete([arc1]);
    await advanceAndSettle(scheduler, 200, engine);
    assert.equal(deltas.length, 1, 'M2: detaching from 1 of 2 watched structures must keep member alive');

    // Detach from extra2 -> now mNode is removed from canvas!
    mem.emitExternalDelete([arc2]);
    await advanceAndSettle(scheduler, 200, engine);
    assert.equal(deltas.length, 2);
    assert.equal(deltas[1]!.deletedIds.length, 1);

    // C8 under autoWatch: false -> live erase of extra1 & extra2 still drains subscriptions to 0!
    mem.emitExternalDelete([extra1, extra2]);
    await advanceAndSettle(scheduler, 200, engine);
    await engine.whenReady();
    assert.equal(engine.eventBridge.activeSubscriptionCount, 0);
    assert.equal(mem.activeEvents.size, 0, 'C8: live erase under autoWatch:false must drain orphaned server subs');
    assert.equal(errors.length, 0);
    await engine.dispose();
  }

  // 4. M3 shared multi-language nrel_main_idtf link under watchElementConnectors: true folds with 0 raw leaks
  {
    const errors: ScServerError[] = [];
    const engine = new OstisSyncEngine({
      webSocketFactory: mem.createWebSocketFactory(),
      scheduler,
      watchElementConnectors: true,
      onProtocolError: (e) => errors.push(e),
    });
    const deltas: ScMemoryDelta[] = [];
    engine.subscribeDelta((d) => deltas.push(d));
    await engine.connect('ws://127.0.0.1:8090');

    const doc = createDocument();
    const nTarget = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'm3_shared_target' });
    const rep = await engine.pushProjection(projectDocumentSemantics(doc));
    const nTargetAddr = rep.assignedAddrs.get(nTarget.id)!;
    await advanceAndSettle(scheduler, 200, engine);
    assert.equal(deltas.length, 0);

    const nrelMain = mem.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
    const langRu = mem.seedKeynode('lang_ru', ScType.ConstNodeClass);
    const langEn = mem.seedKeynode('lang_en', ScType.ConstNodeClass);
    const sharedLink = mem.seedLink(ScType.ConstNodeLink, 'OSTIS', 'string');
    const sharedArc = mem.emitExternalCreateEdge(ScType.ConstCommonArc, nTargetAddr, sharedLink);
    mem.seedEdge(ScType.ConstPermPosArc, nrelMain, sharedArc);
    mem.seedEdge(ScType.ConstPermPosArc, langRu, sharedLink);
    mem.seedEdge(ScType.ConstPermPosArc, langEn, sharedLink);
    await advanceAndSettle(scheduler, 200, engine);

    assert.equal(deltas.length, 1);
    assert.equal(deltas[0]!.created.length, 0, 'M3: shared multi-lang nrel_main_idtf must NOT leak raw link/pair');
    assert.deepEqual(deltas[0]!.updated.find((e) => e.id === nTarget.id)?.mainIdtfs, {
      lang_ru: 'OSTIS',
      lang_en: 'OSTIS',
    });
    assert.equal(errors.length, 0);
    await engine.dispose();
  }

  // 5. Multi-level nested empty contours (`cOuter` -> `cInner` -> `n1`) promoted atomically in ONE batch
  {
    const a = createHarness({ mem, scheduler });
    const b = createHarness({ mem, scheduler });
    const docA = createDocument();
    const ctrlA = new EditorController(docA);
    const ctrlB = new EditorController(createDocument());
    b.engine.subscribeDelta((d) => {
      const res = ctrlB.applyExternalDelta(d, { recordInHistory: false });
      assert.deepEqual(res.warnings, [], `Nested empty contour warnings: ${res.warnings.join('; ')}`);
    });
    await a.engine.connect('ws://127.0.0.1:8090');
    await b.engine.connect('ws://127.0.0.1:8090');

    const cOuter = createContour(docA, {
      points: [
        { x: 0, y: 0 },
        { x: 240, y: 0 },
        { x: 240, y: 180 },
        { x: 0, y: 180 },
      ],
      systemIdtf: 'nested_empty_outer',
    });
    const cInner = createContour(docA, {
      points: [
        { x: 20, y: 20 },
        { x: 160, y: 20 },
        { x: 160, y: 120 },
        { x: 20, y: 120 },
      ],
      systemIdtf: 'nested_empty_inner',
    });
    const nLeaf = createNode(docA, { scType: ScType.ConstNode.value, systemIdtf: 'nested_empty_leaf' });

    const rep0 = await a.engine.pushProjection(projectDocumentSemantics(docA));
    ctrlA.bindScAddrs(rep0.assignedAddrs);
    const outerAddr = rep0.assignedAddrs.get(cOuter.id)!;
    const innerAddr = rep0.assignedAddrs.get(cInner.id)!;
    const leafAddr = rep0.assignedAddrs.get(nLeaf.id)!;
    await advanceAndSettle(scheduler, 250, a.engine, b.engine);

    const prevA = projectDocumentSemantics(docA);
    cInner.parentId = cOuter.id;
    nLeaf.parentId = cInner.id;
    const nextA = projectDocumentSemantics(docA);
    await a.engine.applyDelta(computeSemanticDelta(prevA, nextA, { ignoreScAddr: true }), {
      projection: nextA,
      previousProjection: prevA,
    });
    await advanceAndSettle(scheduler, 250, a.engine, b.engine);

    const docB = ctrlB.getDocument();
    assert.deepEqual(validateDocument(docB), []);
    const projB = projectDocumentSemantics(docB);
    const bOuter = [...projB.elements.values()].find((e) => e.scAddr === outerAddr)!;
    const bInner = [...projB.elements.values()].find((e) => e.scAddr === innerAddr)!;
    const bLeaf = [...projB.elements.values()].find((e) => e.scAddr === leafAddr)!;
    assert.equal(bOuter.kind, 'contour');
    assert.equal(bInner.kind, 'contour');
    assert.equal(bInner.parentId, bOuter.id);
    assert.equal(bLeaf.parentId, bInner.id);
    assert.equal(a.errors.length, 0);
    assert.equal(b.errors.length, 0);
    await a.engine.dispose();
    await b.engine.dispose();
  }

  assert.equal(mem.activeEvents.size, 0);
  assert.equal(scheduler.pendingCount, 0);
});
