/*
 * Phase 2.4 UI & hook tests for `src/app/` Stage 2 `sc-server` integration:
 * `browserWebSocket.ts`, `ostisHelpers.ts`, `ostisSyncOps.ts`, `useOstisSync.ts`,
 * `OstisPanel.tsx`, `OstisConnectionCard.tsx`, `OstisExplorerSection.tsx`, `OstisActionRunner.tsx`,
 * `TopBar.tsx`, and `InspectorPanel.tsx` running in `happy-dom` against `MockScMemory`.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { act, createElement, useState } from 'react';
import { AddElementCommand } from '../src/core/commands.ts';
import { buildNode, createDocument } from '../src/core/document.ts';
import type { ScgNode } from '../src/core/model.ts';
import type { ScAddr } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/types.ts';
import { EditorController } from '../src/input/controller.ts';
import { ScServerError } from '../src/ostis/index.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import type * as BrowserWsMod from '../src/app/browserWebSocket.ts';
import type * as InspectorPanelMod from '../src/app/InspectorPanel.tsx';
import type * as OstisHelpersMod from '../src/app/ostisHelpers.ts';
import type * as TopBarMod from '../src/app/TopBar.tsx';
import type * as UseOstisSyncMod from '../src/app/useOstisSync.ts';
import type { DocumentIO } from '../src/app/useDocumentIO.ts';
import {
  changeControlValue,
  clickElement,
  createDomTestEnv,
  createViteLoader,
  flushAsync,
} from './helpers/domHarness.ts';
import { MockScMemory } from './helpers/mockScMemory.ts';
import type { CapturedWireFrame } from './helpers/mockScSocket.ts';

const loader = await createViteLoader();
after(async () => {
  await loader.close();
});

const browserWsMod = await loader.load<typeof BrowserWsMod>('/src/app/browserWebSocket.ts');
const helpersMod = await loader.load<typeof OstisHelpersMod>('/src/app/ostisHelpers.ts');
const { useOstisSync } = await loader.load<typeof UseOstisSyncMod>('/src/app/useOstisSync.ts');
const { InspectorPanel } = await loader.load<typeof InspectorPanelMod>('/src/app/InspectorPanel.tsx');
const { TopBar } = await loader.load<typeof TopBarMod>('/src/app/TopBar.tsx');

function makeStubIo(): DocumentIO {
  return {
    docName: 'test.scs',
    saveEncoding: 'utf-8',
    setSaveEncoding: () => {},
    selectedSampleId: '',
    loadSample: async () => {},
    loadScsText: () => {},
    openFile: async () => {},
    newDocument: () => {},
    saveGwf: () => {},
    saveScsFile: () => {},
    downloadScs: () => {},
    exportSvg: () => {},
    exportPng: async () => {},
    fileInputRef: { current: null },
  };
}

function seedActionKb(mem: MockScMemory): {
  actionInitiated: ScAddr;
  actionFinished: ScAddr;
  actionFinishedSuccessfully: ScAddr;
  nrelResult: ScAddr;
  actionClass: ScAddr;
  resultStruct: ScAddr;
  neighborConcept: ScAddr;
} {
  const action = mem.seedKeynode('action', ScType.ConstNodeClass);
  const infoAction = mem.seedKeynode('information_action', ScType.ConstNodeClass);
  const actionInitiated = mem.seedKeynode('action_initiated', ScType.ConstNodeClass);
  const actionFinished = mem.seedKeynode('action_finished', ScType.ConstNodeClass);
  const actionFinishedSuccessfully = mem.seedKeynode('action_finished_successfully', ScType.ConstNodeClass);
  mem.seedKeynode('action_finished_unsuccessfully', ScType.ConstNodeClass);
  mem.seedKeynode('action_finished_with_error', ScType.ConstNodeClass);
  const nrelResult = mem.seedKeynode('nrel_result', ScType.ConstNodeNonRole);
  const nrelInclusion = mem.seedKeynode('nrel_inclusion', ScType.ConstNodeNonRole);
  mem.seedKeynode('rrel_1', ScType.ConstNodeRole);
  mem.seedKeynode('rrel_2', ScType.ConstNodeRole);
  mem.seedKeynode('rrel_3', ScType.ConstNodeRole);

  const actionClass = mem.seedKeynode('action_demo_search', ScType.ConstNodeClass);
  mem.seedMainIdtf(actionClass, 'lang_ru', 'Демо-поиск в БЗ');
  const incArc = mem.seedEdge(ScType.ConstCommonArc, infoAction, actionClass);
  mem.seedEdge(ScType.ConstPermPosArc, nrelInclusion, incArc);
  assert.ok(action > 0);

  const workspace = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
  const ostisNode = mem.seedKeynode('concept_ostis_demo', ScType.ConstNodeClass);
  mem.seedMainIdtf(ostisNode, 'lang_ru', 'База знаний OSTIS');
  const neighborConcept = mem.seedKeynode('concept_sc_agent_demo', ScType.ConstNodeClass);
  mem.seedMainIdtf(neighborConcept, 'lang_ru', 'Агент обработки знаний');
  const edge = mem.seedEdge(ScType.ConstPermPosArc, ostisNode, neighborConcept);
  mem.seedEdge(ScType.ConstPermPosArc, workspace, ostisNode);
  mem.seedEdge(ScType.ConstPermPosArc, workspace, neighborConcept);
  mem.seedEdge(ScType.ConstPermPosArc, workspace, edge);

  const resultStruct = mem.seedNode(ScType.ConstNodeStructure);
  const resNode = mem.seedKeynode('agent_found_node', ScType.ConstNode);
  mem.seedMainIdtf(resNode, 'lang_ru', 'Найденный ответ агента');
  mem.seedEdge(ScType.ConstPermPosArc, resultStruct, resNode);

  return {
    actionInitiated,
    actionFinished,
    actionFinishedSuccessfully,
    nrelResult,
    actionClass,
    resultStruct,
    neighborConcept,
  };
}

function extractInitiatedActionAddr(frame: CapturedWireFrame, actionInitiatedAddr: ScAddr): ScAddr | null {
  if (frame.type !== 'create_elements' || !Array.isArray(frame.payload) || frame.payload.length !== 1) return null;
  const item = frame.payload[0] as Record<string, unknown>;
  const src = item['src'] as { type?: string; value?: number } | undefined;
  const trg = item['trg'] as { type?: string; value?: number } | undefined;
  return item['el'] === 'edge' && src?.type === 'addr' && src.value === actionInitiatedAddr && trg?.type === 'addr'
    ? (trg.value ?? null)
    : null;
}

test('ostisHelpers & browserWebSocket: validate URLs, detect HTTPS Mixed Content, summarize +N ~M -K deltas, and build template presets', () => {
  assert.equal(browserWsMod.validateWsEndpointUrl('  ws://localhost:8090 '), 'ws://localhost:8090');
  assert.equal(browserWsMod.validateWsEndpointUrl('wss://kb.example.org/ws'), 'wss://kb.example.org/ws');
  assert.throws(() => browserWsMod.validateWsEndpointUrl('   '), /Укажите адрес sc-server/);
  assert.throws(() => browserWsMod.validateWsEndpointUrl('http://localhost:8090'), /ws:\/\/ или wss:\/\//);
  assert.throws(() => browserWsMod.validateWsEndpointUrl('not a url'), /Некорректный адрес WebSocket/);

  // Mixed Content warning fires ONLY for https: + non-loopback ws://.
  const mixed = browserWsMod.detectMixedContentWarning('ws://192.168.1.42:8090', 'https:');
  assert.ok(mixed !== null && /adb reverse tcp:8090 tcp:8090/.test(mixed));
  assert.equal(browserWsMod.detectMixedContentWarning('ws://localhost:8090', 'https:'), null);
  assert.equal(browserWsMod.detectMixedContentWarning('wss://192.168.1.42:8090', 'https:'), null);
  assert.equal(browserWsMod.detectMixedContentWarning('ws://192.168.1.42:8090', 'http:'), null);

  const summary = helpersMod.summarizeSemanticDelta({
    created: [
      { id: '1', kind: 'node', scType: ScType.ConstNode.value, systemIdtf: 'a', mainIdtfs: {}, parentId: '0' },
      { id: '2', kind: 'node', scType: ScType.ConstNode.value, systemIdtf: 'b', mainIdtfs: {}, parentId: '0' },
    ],
    updated: [{ id: '3', kind: 'node', scType: ScType.ConstNode.value, systemIdtf: 'c', mainIdtfs: {}, parentId: '0' }],
    deletedIds: ['4'],
  });
  assert.deepEqual(summary, { created: 2, updated: 1, deleted: 1, total: 4 });
  assert.equal(helpersMod.formatDeltaBadge(summary), '+2 ~1 -1');
  assert.equal(helpersMod.formatDeltaBadge(helpersMod.EMPTY_DELTA_SUMMARY), '');

  assert.equal(helpersMod.formatConnectionStatusLabel('connected'), 'Подключён');
  assert.equal(helpersMod.formatConnectionStatusLabel('disconnected'), 'Оффлайн');
  assert.equal(helpersMod.formatActionStatusMeta('successfully').tone, 'success');
  assert.equal(helpersMod.formatActionStatusMeta('with_error').tone, 'danger');
  assert.equal(helpersMod.formatHitTypeBadge(ScType.ConstNodeStructure.value), 'Структура');
  assert.equal(helpersMod.formatHitTypeBadge(ScType.ConstNodeClass.value), 'Класс');

  assert.equal(
    helpersMod.getHitDisplayLabel({ addr: 10, systemIdtf: 'x', mainIdtfs: { lang_ru: 'Пример', lang_en: 'Sample' } }),
    'Пример',
  );
  assert.equal(helpersMod.getHitDisplayLabel({ addr: 10, systemIdtf: '', mainIdtfs: {} }), '@10');

  const timeoutHint = helpersMod.formatOstisErrorHint(
    new ScServerError('TRANSPORT_TIMEOUT', 'RPC timed out'),
    'ws://localhost:8090',
    'http:',
  );
  assert.match(timeoutHint.title, /не ответил вовремя/i);
  assert.ok(timeoutHint.tip !== undefined);

  const lanErrorHint = helpersMod.formatOstisErrorHint(
    new ScServerError('TRANSPORT_CLOSED', 'Socket closed'),
    'ws://192.168.0.5:8090',
    'https:',
  );
  assert.match(lanErrorHint.tip ?? '', /adb reverse/);

  assert.equal(helpersMod.TEMPLATE_PRESETS.length, 3);
  assert.equal(helpersMod.TEMPLATE_PRESETS[0]!.buildScs('my_ws'), 'my_ws _-> _el;;');
  assert.equal(
    helpersMod.TEMPLATE_PRESETS[1]!.buildScs('my_ws', 'concept_cat'),
    'concept_cat _=> nrel_inclusion:: _subclass;;',
  );
  assert.equal(helpersMod.TEMPLATE_PRESETS[2]!.buildScs('my_ws', 'concept_cat'), '_class _-> concept_cat;;');

  // Strict action target & ordered rrel_1..N argument parser (rejects overflow, @0, holes).
  assert.deepEqual(helpersMod.parseActionTargetInput('@42', 'аргумент'), { ok: true, value: 42 });
  assert.deepEqual(helpersMod.parseActionTargetInput('action_x', 'класс'), { ok: true, value: 'action_x' });
  for (const bad of ['', '   ', '@0', '@-5', '@4294967296', '@1e2', '@abc', '4294967296', 'bad space', 'кириллица']) {
    const parsed = helpersMod.parseActionTargetInput(bad, 'аргумент');
    assert.equal(parsed.ok, false, `must reject invalid target ${JSON.stringify(bad)}`);
  }
  const holeRes = helpersMod.parseActionArgsDraft([{ raw: '' }, { raw: '@42' }]);
  assert.equal(holeRes.ok, false);
  if (!holeRes.ok) assert.match(holeRes.error, /rrel_1.*rrel_2/);
  assert.deepEqual(helpersMod.parseActionArgsDraft([{ raw: '@7' }, { raw: '' }]), { ok: true, args: [7] });

  // Runtime adapter test for createBrowserWebSocketFactory() over a stub globalThis.WebSocket.
  const prevWs = globalThis.WebSocket;
  try {
    const sent: string[] = [];
    const closed: Array<readonly [number | undefined, string | undefined]> = [];
    const instances: StubWs[] = [];
    class StubWs {
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void) | null =
        null;
      readonly url: string;
      constructor(url: string) {
        this.url = url;
        instances.push(this);
      }
      send(data: string): void {
        sent.push(data);
      }
      close(code?: number, reason?: string): void {
        closed.push([code, reason]);
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = StubWs;
    const factory = browserWsMod.createBrowserWebSocketFactory();
    const sock = factory('ws://localhost:8090');
    assert.equal(sock.readyState, 1);
    let opened = false;
    let msgData: unknown = null;
    let closeCode = 0;
    const onOpen = () => {
      opened = true;
    };
    const onMessage = (ev: { readonly data: unknown }) => {
      msgData = ev.data;
    };
    const onClose = (ev: { readonly code?: number }) => {
      closeCode = ev.code ?? 0;
    };
    sock.onopen = onOpen;
    sock.onmessage = onMessage;
    sock.onclose = onClose;
    assert.equal(sock.onopen, onOpen, 'onopen getter must return exact assigned handler');
    assert.equal(sock.onmessage, onMessage, 'onmessage getter must return exact assigned handler');
    assert.equal(sock.onclose, onClose, 'onclose getter must return exact assigned handler');
    const lastInstance = instances[0];
    lastInstance?.onopen?.({} as Event);
    lastInstance?.onmessage?.({ data: '{"ok":1}' });
    lastInstance?.onclose?.({ code: 1000, reason: 'done', wasClean: true });
    assert.equal(opened, true);
    assert.equal(msgData, '{"ok":1}');
    assert.equal(closeCode, 1000);
    sock.send('hello');
    sock.close(1000, 'bye');
    assert.deepEqual(sent, ['hello']);
    assert.deepEqual(closed, [[1000, 'bye']]);

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = undefined;
    assert.throws(
      () => factory('ws://localhost:8090'),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'ScServerError' &&
        (err as { readonly code?: string }).code === 'TRANSPORT_CLOSED',
    );
  } finally {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
  }
});

async function waitUntil(pred: () => boolean, maxTurns = 80): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (pred()) return;
    await flushAsync(2);
  }
}

test('OstisPanel + useOstisSync + TopBar + InspectorPanel: connect, push (+1), inspect @scAddr, search & pull neighborhood without shifting pinned node, run sc-agent, defer during active gesture, and leak 0 resources', async () => {
  const env = createDomTestEnv();
  const mem = new MockScMemory();
  const kb = seedActionKb(mem);

  mem.onBeforeWireReply = (frame) => {
    const actionAddr = extractInitiatedActionAddr(frame, kb.actionInitiated);
    if (actionAddr === null) return;
    queueMicrotask(() => {
      const resArc = mem.seedEdge(ScType.ConstCommonArc, actionAddr, kb.resultStruct);
      mem.seedEdge(ScType.ConstPermPosArc, kb.nrelResult, resArc);
      mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kb.actionFinishedSuccessfully, actionAddr);
      mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kb.actionFinished, actionAddr);
    });
  };

  try {
    const doc = createDocument();
    const controller = new EditorController(doc, { surfaceWidth: 1000, surfaceHeight: 700 });
    const toasts: string[] = [];
    const io = makeStubIo();

    function Workbench() {
      const [, setRev] = useState(0);
      const [tab, setTab] = useState<'inspector' | 'scs' | 'ostis' | 'spec'>('ostis');
      const ostis = useOstisSync(controller, (m) => toasts.push(m), {
        webSocketFactory: mem.createWebSocketFactory(),
        establishSessionMarker: false,
        initialEndpointUrl: 'ws://mock:8090',
        initialWorkspaceIdtf: 'ostis_studio_workspace',
      });
      return createElement(
        'div',
        null,
        createElement(TopBar, {
          controller,
          io,
          panelOpen: true,
          panelTab: tab,
          onTogglePanel: (next) => {
            setTab(next);
            setRev((r) => r + 1);
          },
          themeMode: 'light',
          onToggleTheme: () => {},
          compactScsImport: true,
          onToggleCompactScsImport: () => {},
          hideDictionaryNodes: true,
          redundantDictCount: 0,
          onToggleHideDictionaryNodes: () => {},
          saveScsWithLayout: true,
          onToggleSaveScsWithLayout: () => {},
          gridStyle: 'lines',
          onSetGridStyle: () => {},
          zoomPercent: 100,
          counts: { nodes: controller.getDocument().elements.size, pairs: 0, buses: 0, contours: 0 },
          isFullscreen: false,
          onToggleFullscreen: () => {},
          ostis,
          showToast: (m) => toasts.push(m),
        }),
        createElement(InspectorPanel, {
          controller,
          theme: LIGHT_THEME,
          activeTab: tab,
          onChangeTab: setTab,
          onClose: () => {},
          onDownloadScs: () => {},
          ostis,
          onToast: (m) => toasts.push(m),
        }),
      );
    }

    const mounted = env.mountReact(createElement(Workbench));
    const root = mounted.container;

    // 1. Offline initial state: 0 network sockets/events, clean status label.
    assert.match(root.textContent ?? '', /Оффлайн/);
    assert.equal(mem.activeEvents.size, 0);

    // 2. Connect via UI button and wait for full connect + trackProjection completion.
    const connectBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Подключиться к БЗ'),
    )!;
    clickElement(connectBtn);
    await waitUntil(() => {
      const disc = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Отключиться'),
      );
      return (root.textContent ?? '').includes('Подключён') && disc !== undefined && !disc.disabled;
    });
    assert.match(root.textContent ?? '', /Подключён/);

    // 3. Draw a local pinned node at exact coordinates (123, 456) and verify +1 badge appears.
    const nodeDraft = buildNode(
      controller.getDocument(),
      { scType: ScType.ConstNodeClass.value, pos: { x: 123, y: 456 }, systemIdtf: 'my_pinned_node' },
      'local_1',
    );
    act(() => {
      controller.executeCommand(new AddElementCommand(nodeDraft));
    });
    const getPinnedNode = (): ScgNode => controller.getDocument().elements.get('local_1') as ScgNode;
    await waitUntil(() => {
      const btn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Отправить (+1)'),
      );
      return btn !== undefined && !btn.disabled;
    });
    assert.match(root.querySelector('.ostis-delta-pill')?.textContent ?? '', /\+1/);

    // 4. Push via UI button -> binds @scAddr and clears pending delta.
    const pushBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Отправить (+1)'),
    )!;
    clickElement(pushBtn);
    await waitUntil(() => getPinnedNode().scAddr !== undefined && root.querySelector('.ostis-delta-pill') === null);
    const boundAddr = getPinnedNode().scAddr;
    assert.ok(
      boundAddr !== undefined && boundAddr > 0,
      `Push must bind scAddr on local node (error=${root.querySelector('.ostis-error-box')?.textContent ?? 'none'}, toasts=${JSON.stringify(toasts)})`,
    );
    assert.equal(root.querySelector('.ostis-delta-pill'), null, 'pending delta badge must clear after push');

    // 5. Switch to Inspector tab with pinned node selected -> verify @scAddr chip & "Окрестность" button.
    act(() => {
      controller.select(['local_1']);
    });
    const inspectorTabBtn = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (b) => b.textContent === 'Свойства',
    )!;
    clickElement(inspectorTabBtn);
    assert.equal(root.querySelector('.scaddr-chip')?.textContent, `@${boundAddr}`);
    const quickNbrBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'Окрестность',
    );
    assert.ok(
      quickNbrBtn !== undefined,
      'InspectorPanel must expose quick 1-hop neighborhood button for bound elements',
    );

    // 6. Switch back to БЗ tab, search KB by Russian mainIdtf, and pull neighborhood without moving pinnedNode!
    const ostisTabBtn = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) =>
      b.textContent?.includes('БЗ'),
    )!;
    clickElement(ostisTabBtn);
    const searchInput = root.querySelector<HTMLInputElement>('input[aria-label="Поиск понятий в базе знаний"]')!;
    changeControlValue(searchInput, 'База знаний');
    const searchBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Найти'),
    )!;
    clickElement(searchBtn);
    await waitUntil(() => (root.querySelector('.ostis-hit-list')?.textContent ?? '').includes('База знаний OSTIS'));
    assert.match(root.querySelector('.ostis-hit-list')?.textContent ?? '', /База знаний OSTIS/);

    const hitNbrBtn = [...root.querySelectorAll<HTMLButtonElement>('.ostis-hit-list button')].find(
      (b) => b.textContent === 'Окрестность',
    )!;
    clickElement(hitNbrBtn);
    await waitUntil(() =>
      [...controller.getDocument().elements.values()].some((el) => el.scAddr === kb.neighborConcept),
    );
    assert.equal(getPinnedNode().pos.x, 123, 'pinned local node X must NOT shift on neighborhood merge');
    assert.equal(getPinnedNode().pos.y, 456, 'pinned local node Y must NOT shift on neighborhood merge');
    const hasPulledNeighbor = [...controller.getDocument().elements.values()].some(
      (el) => el.scAddr === kb.neighborConcept,
    );
    assert.equal(hasPulledNeighbor, true, '1-hop neighborhood neighbor must appear on canvas');

    // 7. Action Runner: list classes, fill rrel_1 from selected node ("С холста"), execute action -> pulls nrel_result!
    const refreshActionsBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Список'),
    )!;
    clickElement(refreshActionsBtn);
    await waitUntil(() => root.querySelector('section[aria-label="Запуск sc-агентов"] select') !== null);
    const actionSelect = root.querySelector<HTMLSelectElement>('section[aria-label="Запуск sc-агентов"] select')!;
    assert.ok(actionSelect !== null);
    changeControlValue(actionSelect, 'action_demo_search');

    const useSelectedBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === 'С холста',
    )!;
    clickElement(useSelectedBtn);
    const rrel1Input = root.querySelector<HTMLInputElement>('input[aria-label="Аргумент rrel_1"]')!;
    assert.equal(rrel1Input.value, `@${boundAddr}`);

    const runActionBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Запустить агент'),
    )!;
    clickElement(runActionBtn);
    await waitUntil(() =>
      [...controller.getDocument().elements.values()].some((el) => el.systemIdtf === 'agent_found_node'),
    );
    assert.match(root.querySelector('.ostis-result-box')?.textContent ?? '', /Выполнено успешно/);
    assert.equal(getPinnedNode().pos.x, 123, 'pinned local node X must NOT shift when agent nrel_result arrives');
    assert.equal(getPinnedNode().pos.y, 456, 'pinned local node Y must NOT shift when agent nrel_result arrives');
    const hasAgentNode = [...controller.getDocument().elements.values()].some(
      (el) => el.systemIdtf === 'agent_found_node',
    );
    assert.equal(hasAgentNode, true, 'nrel_result node from sc-agent must be merged onto canvas');

    // 8. Active gesture deferral: incoming live ScEvent delta waits until gesture completes!
    const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
    const liveRemoteNode = mem.seedKeynode('live_deferred_node', ScType.ConstNode);
    act(() => {
      controller.setGesture({
        mode: 'drag',
        pointerId: 1,
        startScreen: { x: 0, y: 0 },
        lastScene: { x: 0, y: 0 },
        moved: true,
        targets: ['local_1'],
        mergeKey: 'drag-test',
        tappedId: null,
      });
    });
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, liveRemoteNode);
    // Wait past EventBridge's 120 ms batch delay (flush timers) while gesture is STILL active.
    act(() => {
      env.flushTimers();
    });
    await flushAsync(16);
    assert.equal(
      [...controller.getDocument().elements.values()].some((el) => el.scAddr === liveRemoteNode),
      false,
      'incoming live ScEvent delta must stay deferred while pointer gesture is active',
    );
    // Finish gesture and trigger controller notification -> deferred delta flushes onto canvas!
    act(() => {
      controller.setGesture(null);
      controller.notify();
    });
    await waitUntil(() => [...controller.getDocument().elements.values()].some((el) => el.scAddr === liveRemoteNode));
    assert.equal(
      [...controller.getDocument().elements.values()].some((el) => el.scAddr === liveRemoteNode),
      true,
      'deferred live delta must apply as soon as pointer gesture finishes',
    );
    assert.equal(getPinnedNode().pos.x, 123);
    assert.equal(getPinnedNode().pos.y, 456);

    // 9. Disconnect & unmount cleanly: 0 server subscriptions, 0 leaked DOM timers/listeners.
    const disconnectBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Отключиться'),
    )!;
    clickElement(disconnectBtn);
    await waitUntil(() => mem.activeEvents.size === 0 && getPinnedNode().scAddr === undefined);
    assert.equal(mem.activeEvents.size, 0, 'disconnect must destroy all server ScEvent subscriptions');
    assert.equal(getPinnedNode().scAddr, undefined, 'disconnect must unbind @scAddr from document elements');

    mounted.unmount();
    await flushAsync(6);
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('OstisPanel: invalid URL error card, Live Auto-Sync toggle, SCs template preset panel, and applyExternalLayout revision bump', async () => {
  const env = createDomTestEnv();
  const mem = new MockScMemory();
  seedActionKb(mem);
  try {
    const controller = new EditorController(createDocument());
    const revBeforeEmpty = controller.getRevision();
    assert.equal(
      controller.applyExternalLayout({
        nodePositions: new Map(),
        pairShapes: new Map(),
        busPoints: new Map(),
        contourPoints: new Map(),
      }),
      false,
      'empty external layout snapshot must not bump revision',
    );
    assert.equal(controller.getRevision(), revBeforeEmpty);

    const toasts: string[] = [];
    function PanelOnly() {
      const ostis = useOstisSync(controller, (m) => toasts.push(m), {
        webSocketFactory: mem.createWebSocketFactory(),
        establishSessionMarker: false,
        initialEndpointUrl: 'http://invalid-protocol:8090',
        initialWorkspaceIdtf: 'ostis_studio_workspace',
      });
      return createElement(InspectorPanel, {
        controller,
        theme: LIGHT_THEME,
        activeTab: 'ostis',
        onChangeTab: () => {},
        onClose: () => {},
        onDownloadScs: () => {},
        ostis,
        onToast: (m) => toasts.push(m),
      });
    }

    const mounted = env.mountReact(createElement(PanelOnly));
    const root = mounted.container;

    // 1. Invalid URL surfaces clear error box and does not open any socket.
    const connectBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Подключиться к БЗ'),
    )!;
    clickElement(connectBtn);
    await flushAsync(4);
    assert.match(root.querySelector('.ostis-error-box')?.textContent ?? '', /ws:\/\/ или wss:\/\//);

    // 2. Fix URL, connect, switch to Live mode, add node -> auto-sync pushes after debounce!
    const urlInput = root.querySelector<HTMLInputElement>('input[placeholder="ws://localhost:8090"]')!;
    changeControlValue(urlInput, 'ws://mock:8090');
    clickElement(connectBtn);
    await waitUntil(() => (root.textContent ?? '').includes('Подключён'));

    const liveBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Live')!;
    clickElement(liveBtn);
    assert.equal(liveBtn.getAttribute('aria-pressed'), 'true');

    const autoNode = buildNode(
      controller.getDocument(),
      { scType: ScType.ConstNode.value, pos: { x: 50, y: 60 }, systemIdtf: 'auto_live_node' },
      'live_1',
    );
    act(() => {
      controller.executeCommand(new AddElementCommand(autoNode));
    });
    // Flush the 450 ms live debounce timer deterministically.
    act(() => {
      env.flushTimers();
    });
    await waitUntil(() => (controller.getDocument().elements.get('live_1')?.scAddr ?? 0) > 0);
    assert.ok(
      (controller.getDocument().elements.get('live_1')?.scAddr ?? 0) > 0,
      'Live mode must auto-push local edits',
    );

    // 3. Expand SCs template block and apply preset button.
    const templateToggle = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Поиск по шаблону'),
    )!;
    clickElement(templateToggle);
    const presetBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Подклассы понятия'),
    )!;
    clickElement(presetBtn);
    const textarea = root.querySelector<HTMLTextAreaElement>('textarea.ostis-mono-textarea')!;
    assert.match(textarea.value, /nrel_inclusion/);

    mounted.unmount();
    await flushAsync(6);
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('OstisPanel regressions: local doc switch in Live mode protects remote KB, mid-push local edit stays pending, agent result with existing @scAddr creates 0 phantom deletes, SCs template search merges matches, malformed action input blocked in UI, and reconnect can be cancelled', async () => {
  const env = createDomTestEnv();
  const mem = new MockScMemory();
  const kb = seedActionKb(mem);

  try {
    const controller = new EditorController(createDocument(), { surfaceWidth: 1000, surfaceHeight: 700 });
    const toasts: string[] = [];

    function PanelHarness() {
      const ostis = useOstisSync(controller, (m) => toasts.push(m), {
        webSocketFactory: mem.createWebSocketFactory(),
        establishSessionMarker: false,
        initialEndpointUrl: 'ws://mock:8090',
        initialWorkspaceIdtf: 'ostis_studio_workspace',
      });
      return createElement(InspectorPanel, {
        controller,
        theme: LIGHT_THEME,
        activeTab: 'ostis',
        onChangeTab: () => {},
        onClose: () => {},
        onDownloadScs: () => {},
        ostis,
        onToast: (m) => toasts.push(m),
      });
    }

    const mounted = env.mountReact(createElement(PanelHarness));
    const root = mounted.container;

    // 1. Connect and push local_1 at (111, 222).
    const findBtn = (needle: string): HTMLButtonElement | undefined =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(needle));

    clickElement(findBtn('Подключиться к БЗ')!);
    await waitUntil(() => {
      const disc = findBtn('Отключиться');
      return (root.textContent ?? '').includes('Подключён') && disc !== undefined && !disc.disabled;
    });

    const node1 = buildNode(
      controller.getDocument(),
      { scType: ScType.ConstNodeClass.value, pos: { x: 111, y: 222 }, systemIdtf: 'regression_node_1' },
      'local_1',
    );
    act(() => {
      controller.executeCommand(new AddElementCommand(node1));
    });
    await waitUntil(() => findBtn('Отправить (+1)') !== undefined);
    clickElement(findBtn('Отправить (+1)')!);
    await waitUntil(() => (controller.getDocument().elements.get('local_1')?.scAddr ?? 0) > 0);
    const addr1 = controller.getDocument().elements.get('local_1')!.scAddr!;
    assert.ok(addr1 > 0 && mem.has(addr1));

    // 2. Bug 3 regression: agent returns a structure containing ALREADY-PUSHED `addr1` -> must NOT create phantom delete!
    mem.seedEdge(ScType.ConstPermPosArc, kb.resultStruct, addr1);
    mem.onBeforeWireReply = (frame) => {
      const actionAddr = extractInitiatedActionAddr(frame, kb.actionInitiated);
      if (actionAddr === null) return;
      queueMicrotask(() => {
        const resArc = mem.seedEdge(ScType.ConstCommonArc, actionAddr, kb.resultStruct);
        mem.seedEdge(ScType.ConstPermPosArc, kb.nrelResult, resArc);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kb.actionFinishedSuccessfully, actionAddr);
        mem.emitExternalCreateEdge(ScType.ConstPermPosArc, kb.actionFinished, actionAddr);
      });
    };
    const actionInput = root.querySelector<HTMLInputElement>('input[placeholder*="action_search"]')!;
    changeControlValue(actionInput, 'action_demo_search');
    clickElement(findBtn('Запустить агент')!);
    await waitUntil(() =>
      [...controller.getDocument().elements.values()].some((e) => e.systemIdtf === 'agent_found_node'),
    );
    await flushAsync(4);
    assert.match(root.textContent ?? '', /Нет неотправленных локальных изменений/);
    assert.equal(findBtn('Синхронизировано')?.disabled, true, 'existing @scAddr in agent result must NOT produce -1');
    const local1After = controller.getDocument().elements.get('local_1') as ScgNode;
    assert.equal(local1After.pos.x, 111);
    assert.equal(local1After.pos.y, 222);

    // 3. Bug 6 regression: malformed @4294967296 and rrel_1 hole rejected inline with 0 createElements RPCs!
    const createsBeforeBadAction = mem.rpcCounts.createElements;
    changeControlValue(actionInput, '@4294967296');
    clickElement(findBtn('Запустить агент')!);
    await flushAsync(2);
    assert.match(
      root.querySelector('section[aria-label="Запуск sc-агентов"] [role="alert"]')?.textContent ?? '',
      /1\.\.4294967295/,
    );
    assert.equal(mem.rpcCounts.createElements, createsBeforeBadAction);

    changeControlValue(actionInput, 'action_demo_search');
    clickElement(findBtn('+ Добавить rrel_2')!);
    const rrel2Input = root.querySelector<HTMLInputElement>('input[aria-label="Аргумент rrel_2"]')!;
    changeControlValue(rrel2Input, `@${addr1}`);
    clickElement(findBtn('Запустить агент')!);
    await flushAsync(2);
    assert.match(
      root.querySelector('section[aria-label="Запуск sc-агентов"] [role="alert"]')?.textContent ?? '',
      /rrel_1.*rrel_2/,
    );
    assert.equal(mem.rpcCounts.createElements, createsBeforeBadAction);

    // 4. Bug 7F regression: non-empty SCs ScTemplate search returns real matches and merges onto canvas without moving local_1.
    clickElement(findBtn('Поиск по шаблону')!);
    const runTemplateBtn = findBtn('Выполнить поиск по шаблону')!;
    clickElement(runTemplateBtn);
    await waitUntil(() => (root.textContent ?? '').includes('Последний запрос: совпадений'));
    assert.match(root.textContent ?? '', /Последний запрос: совпадений [1-9]/);
    assert.ok(
      [...controller.getDocument().elements.values()].some((e) => e.systemIdtf === 'concept_ostis_demo'),
      'SCs template matches must be merged onto canvas',
    );
    assert.equal((controller.getDocument().elements.get('local_1') as ScgNode).pos.x, 111);

    // 5. Bug 2 regression: local edit added DURING an in-flight push must remain pending (+1), NOT swallowed as synced!
    const node2 = buildNode(
      controller.getDocument(),
      { scType: ScType.ConstNode.value, pos: { x: 200, y: 200 }, systemIdtf: 'mid_push_first' },
      'local_2',
    );
    act(() => {
      controller.executeCommand(new AddElementCommand(node2));
    });
    await waitUntil(() => findBtn('Отправить (+1)') !== undefined);
    let injectedDuringPush = false;
    mem.onBeforeWireReply = (frame) => {
      if (frame.type === 'create_elements' && !injectedDuringPush) {
        injectedDuringPush = true;
        const node3 = buildNode(
          controller.getDocument(),
          { scType: ScType.ConstNode.value, pos: { x: 300, y: 300 }, systemIdtf: 'mid_push_second' },
          'local_3',
        );
        controller.executeCommand(new AddElementCommand(node3));
      }
    };
    clickElement(findBtn('Отправить (+1)')!);
    await waitUntil(() => (controller.getDocument().elements.get('local_2')?.scAddr ?? 0) > 0);
    await flushAsync(4);
    assert.equal(controller.getDocument().elements.get('local_3')?.scAddr, undefined);
    assert.ok(
      findBtn('Отправить (+1)') !== undefined,
      'local_3 added during in-flight push must still show +1 pending delta',
    );
    mem.onBeforeWireReply = undefined;

    // 6. Bug 1 regression: switching to a fresh local document in Live mode must NOT delete remote workspace elements!
    clickElement(findBtn('Live')!);
    act(() => {
      controller.loadDocument(createDocument());
    });
    act(() => {
      env.flushTimers();
    });
    await flushAsync(8);
    assert.equal(mem.has(addr1), true, 'switching local document in Live mode must NEVER wipe remote sc-memory');
    assert.equal(
      findBtn('Вручную')?.getAttribute('aria-pressed'),
      'true',
      'Live mode must drop back to Manual on doc switch',
    );

    // 7. Bug 5 & 7A regression: search KB, drop network -> reconnecting exposes cancel button -> disconnect clears stale hits.
    const searchInput = root.querySelector<HTMLInputElement>('input[aria-label="Поиск понятий в базе знаний"]')!;
    changeControlValue(searchInput, 'База знаний');
    clickElement(findBtn('Найти')!);
    await waitUntil(() => (root.querySelector('.ostis-hit-list')?.textContent ?? '').includes('База знаний OSTIS'));

    act(() => {
      mem.simulateNetworkDrop(1006, 'network down');
    });
    await waitUntil(() => (root.textContent ?? '').includes('Переподключение'));
    const cancelReconnectBtn = findBtn('Остановить подключение');
    assert.ok(cancelReconnectBtn !== undefined, 'reconnecting state must expose cancel/disconnect button');
    clickElement(cancelReconnectBtn);
    await waitUntil(() => (root.textContent ?? '').includes('Оффлайн'));
    await flushAsync(4);
    assert.equal(root.querySelector('.ostis-hit-list'), null, 'disconnect must clear stale search hits');
    assert.equal(root.querySelector('.ostis-result-box'), null, 'disconnect must clear stale action result');

    mounted.unmount();
    await flushAsync(6);
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});
