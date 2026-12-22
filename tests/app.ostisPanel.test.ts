/*
 * Phase 2.4 UI & hook tests for `src/app/` Stage 2 `sc-server` integration:
 * `browserWebSocket.ts`, `ostisHelpers.ts`, `ostisSyncOps.ts`, `useOstisSync.ts`,
 * `OstisPanel.tsx`, `OstisConnectionCard.tsx`, `OstisExplorerSection.tsx`, `OstisActionRunner.tsx`,
 * `TopBar.tsx`, and `InspectorPanel.tsx` running in `happy-dom` against `MockScMemory`.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { act, createElement, useState } from 'react';
import { AddElementCommand, createDeleteCommand, SetSystemIdtfCommand } from '../src/core/commands.ts';
import { buildNode, createDocument } from '../src/core/document.ts';
import type { ScgContour, ScgNode } from '../src/core/model.ts';
import { projectDocumentSemantics, type ScAddr } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/types.ts';
import { EditorController } from '../src/input/controller.ts';
import { ScServerError } from '../src/ostis/index.ts';
import { LIGHT_THEME } from '../src/rendering/alphabet.ts';
import type * as BrowserWsMod from '../src/app/browserWebSocket.ts';
import type * as InspectorPanelMod from '../src/app/InspectorPanel.tsx';
import type * as OstisHelpersMod from '../src/app/ostisHelpers.ts';
import type * as OstisProjStateMod from '../src/app/ostisProjectionState.ts';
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
import { FakeScheduler, type CapturedWireFrame } from './helpers/mockScSocket.ts';

const loader = await createViteLoader();
after(async () => {
  await loader.close();
});

const browserWsMod = await loader.load<typeof BrowserWsMod>('/src/app/browserWebSocket.ts');
const helpersMod = await loader.load<typeof OstisHelpersMod>('/src/app/ostisHelpers.ts');
const projStateMod = await loader.load<typeof OstisProjStateMod>('/src/app/ostisProjectionState.ts');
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
  assert.equal(helpersMod.TEMPLATE_PRESETS[0]!.description, 'Показать узлы и ссылки рабочей области');
  assert.equal(helpersMod.TEMPLATE_PRESETS[0]!.buildScs('  my_ws  '), 'my_ws _-> _el;;');
  assert.equal(helpersMod.TEMPLATE_PRESETS[0]!.buildScs('   '), 'ostis_studio_workspace _-> _el;;');
  // M6: Subclasses preset must fall back to `action` (NEVER `workspaceIdtf`) when nothing is selected!
  assert.equal(
    helpersMod.TEMPLATE_PRESETS[1]!.buildScs('ostis_studio_workspace'),
    'action _=> nrel_inclusion:: _subclass;;',
  );
  assert.equal(
    helpersMod.TEMPLATE_PRESETS[1]!.buildScs('my_ws', '  concept_cat  '),
    'concept_cat _=> nrel_inclusion:: _subclass;;',
  );
  assert.equal(helpersMod.TEMPLATE_PRESETS[2]!.buildScs('  my_ws  '), '_class _-> my_ws;;');
  assert.equal(helpersMod.TEMPLATE_PRESETS[2]!.buildScs('my_ws', 'concept_cat'), '_class _-> concept_cat;;');
  assert.equal(helpersMod.resolveEffectiveWorkspaceIdtf('   '), 'ostis_studio_workspace');
  assert.match(helpersMod.formatSyncTime(new Date(2026, 0, 1, 9, 5, 7).getTime()), /^09:05:07$/);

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

    // 3. Expand SCs template block and apply preset button (Rule 6: exact SCs assertion, no proxy regex!).
    const templateToggle = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Поиск по шаблону'),
    )!;
    clickElement(templateToggle);
    const presetBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Подклассы понятия'),
    )!;
    clickElement(presetBtn);
    const textarea = root.querySelector<HTMLTextAreaElement>('textarea.ostis-mono-textarea')!;
    assert.equal(textarea.value, 'action _=> nrel_inclusion:: _subclass;;');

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

test('Red-Team C2, C4, C5, C7 & O1 + same-ID kind-flip layout: live timer vs replace-pull, mergeDelta local-edit preservation, merge tracking, reentrant/gesture replace deferral, and 0 projections on pan/zoom/select', async () => {
  // 1. C4 unit check: mergeDeltaIntoProjection MUST use incoming server element fields, NEVER copy unsynced local edits.
  const baseProj = {
    elements: new Map([
      [
        'local_1',
        {
          id: 'local_1',
          kind: 'node' as const,
          scType: ScType.ConstNode.value,
          systemIdtf: 'initial_v0',
          mainIdtfs: {},
          parentId: '0',
          scAddr: 100,
        },
      ],
    ]),
    canonicalIdByElementId: new Map([['local_1', 'local_1']]),
    busOwnerByBusId: new Map<string, string>(),
  };
  const actualWithLocalEdit = {
    elements: new Map([
      [
        'local_1',
        {
          id: 'local_1',
          kind: 'node' as const,
          scType: ScType.ConstNode.value,
          systemIdtf: 'user_local_v2_unsynced',
          mainIdtfs: {},
          parentId: '0',
          scAddr: 100,
        },
      ],
    ]),
    canonicalIdByElementId: new Map([['local_1', 'local_1']]),
    busOwnerByBusId: new Map<string, string>(),
  };
  const mergedC4 = projStateMod.mergeDeltaIntoProjection(
    baseProj,
    {
      created: [],
      updated: [
        {
          id: 'sc_100',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'server_v1',
          mainIdtfs: {},
          parentId: '0',
          scAddr: 100,
        },
      ],
      deletedIds: [],
    },
    actualWithLocalEdit,
  );
  assert.equal(
    mergedC4.elements.get('local_1')?.systemIdtf,
    'server_v1',
    'C4: baseline must record incoming server_v1, NOT unsynced user_local_v2_unsynced',
  );

  // 1b. Unknown unpulled contour refs in incoming delta normalize to NO_PARENT (0 phantom diff), while locally deleted contour in base is preserved!
  const actualNormalized = {
    elements: new Map([
      [
        'sc_400',
        {
          id: 'sc_400',
          kind: 'node' as const,
          scType: ScType.ConstNode.value,
          systemIdtf: 'orphan_parent_node',
          mainIdtfs: {},
          parentId: '0',
          scAddr: 400,
        },
      ],
    ]),
    canonicalIdByElementId: new Map([['sc_400', 'sc_400']]),
    busOwnerByBusId: new Map<string, string>(),
  };
  const mergedUnknownContour = projStateMod.mergeDeltaIntoProjection(
    projStateMod.createEmptyProjection(),
    {
      created: [
        {
          id: 'sc_400',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'orphan_parent_node',
          mainIdtfs: {},
          parentId: 'sc_999',
          memberContourIds: ['sc_999'],
          scAddr: 400,
        },
      ],
      updated: [],
      deletedIds: [],
    },
    actualNormalized,
  );
  assert.equal(mergedUnknownContour.elements.get('sc_400')?.parentId, '0');
  assert.equal(mergedUnknownContour.elements.get('sc_400')?.memberContourIds, undefined);

  // 2. O1 Rule 7 operation-counter test: createDeltaRecomputer performs 0 projectDocumentSemantics calls on pan/zoom/select/drag.
  const o1Doc = createDocument();
  const o1Ctrl = new EditorController(o1Doc, { surfaceWidth: 800, surfaceHeight: 600 });
  o1Ctrl.executeCommand(
    new AddElementCommand(
      buildNode(o1Ctrl.getDocument(), { scType: ScType.ConstNode.value, systemIdtf: 'o1_n' }, 'n1'),
    ),
  );
  let projectCalls = 0;
  let summaryChangeCount = 0;
  let latestSummary = helpersMod.EMPTY_DELTA_SUMMARY;
  const stableEmptyBaseline = projStateMod.createEmptyProjection();
  const recomputer = projStateMod.createDeltaRecomputer({
    controller: o1Ctrl,
    getStatus: () => 'connected',
    getBaseline: () => stableEmptyBaseline,
    onBoundCountChange: () => {},
    onSummaryChange: (s) => {
      summaryChangeCount++;
      latestSummary = s;
    },
    projectFn: (d) => {
      projectCalls++;
      return projectDocumentSemantics(d);
    },
  });
  const firstSummary = recomputer.recompute();
  assert.equal(projectCalls, 1);
  assert.equal(firstSummary.created, 1);
  // 20 pan / zoom / select / active-gesture notifications -> 0 projectDocumentSemantics calls!
  for (let i = 0; i < 10; i++) {
    const vp = o1Ctrl.getViewport();
    o1Ctrl.setViewport({ ...vp, panX: vp.panX + 10, panY: vp.panY + 5 });
    recomputer.recompute();
    o1Ctrl.setViewport({ ...o1Ctrl.getViewport(), zoom: o1Ctrl.getViewport().zoom * 1.05 });
    recomputer.recompute();
  }
  o1Ctrl.select(['n1']);
  recomputer.recompute();
  assert.equal(projectCalls, 1, 'O1: pan/zoom/select must trigger strictly 0 extra projectDocumentSemantics calls');
  assert.equal(summaryChangeCount, 1);
  assert.equal(
    Object.is(recomputer.recompute(), latestSummary),
    true,
    'O1: summary reference must stay Object.is-stable',
  );

  // Active gesture skips recompute even when document revision changed, until gesture finishes!
  o1Ctrl.executeCommand(new SetSystemIdtfCommand('n1', 'o1_renamed'));
  o1Ctrl.setGesture({
    mode: 'drag',
    pointerId: 1,
    startScreen: { x: 0, y: 0 },
    lastScene: { x: 0, y: 0 },
    moved: true,
    targets: ['n1'],
    mergeKey: 'drag-o1',
    tappedId: null,
  });
  recomputer.recompute();
  assert.equal(projectCalls, 1, 'O1: active gesture must defer projection recompute');
  o1Ctrl.setGesture(null);
  recomputer.recompute();
  assert.equal(projectCalls, 2, 'O1: ending gesture recomputes projection once');

  // 3. Same-ID `node <-> contour` kind-flip in `applyExternalDeltaWithLayout`: unpins flipped ID while keeping unrelated pinned node fixed!
  const flipCtrl = new EditorController(createDocument(), { surfaceWidth: 800, surfaceHeight: 600 });
  flipCtrl.executeCommand(
    new AddElementCommand(
      buildNode(
        flipCtrl.getDocument(),
        { scType: ScType.ConstNode.value, pos: { x: 500, y: 500 }, systemIdtf: 'pinned_anchor' },
        'anchor_1',
      ),
    ),
  );
  flipCtrl.executeCommand(
    new AddElementCommand(
      buildNode(
        flipCtrl.getDocument(),
        { scType: ScType.ConstNodeStructure.value, pos: { x: 10, y: 10 }, systemIdtf: 'flip_target' },
        'flip_1',
      ),
    ),
  );
  helpersMod.applyExternalDeltaWithLayout(
    flipCtrl,
    {
      created: [
        {
          id: 'flip_1',
          kind: 'contour',
          scType: ScType.ConstNodeStructure.value,
          systemIdtf: 'flip_target',
          mainIdtfs: {},
          parentId: '0',
          scAddr: 777,
        },
        {
          id: 'flip_child',
          kind: 'node',
          scType: ScType.ConstNode.value,
          systemIdtf: 'child_inside',
          mainIdtfs: {},
          parentId: 'flip_1',
          memberContourIds: ['flip_1'],
          scAddr: 778,
        },
      ],
      updated: [],
      deletedIds: ['flip_1'],
    },
    false,
  );
  const anchorAfter = flipCtrl.getDocument().elements.get('anchor_1') as ScgNode;
  const flippedContour = flipCtrl.getDocument().elements.get('flip_1') as ScgContour;
  const flippedChild = flipCtrl.getDocument().elements.get('flip_child') as ScgNode;
  assert.equal(anchorAfter.pos.x, 500, 'unrelated pinned node must remain at exact x=500');
  assert.equal(anchorAfter.pos.y, 500, 'unrelated pinned node must remain at exact y=500');
  assert.equal(flippedContour.kind, 'contour');
  // Contour polygon must surround its child (not stay stuck at placeholder (0,0)-(160,100) while child is elsewhere).
  const xs = flippedContour.points.map((p) => p.x);
  const ys = flippedContour.points.map((p) => p.y);
  assert.ok(
    flippedChild.pos.x >= Math.min(...xs) &&
      flippedChild.pos.x <= Math.max(...xs) &&
      flippedChild.pos.y >= Math.min(...ys) &&
      flippedChild.pos.y <= Math.max(...ys),
    'kind-flipped same-ID contour must be unpinned and laid out around its child',
  );

  // 4. Full DOM hook test for C2, C5, C7, m4 (FakeScheduler), and O1 React re-render stability!
  const env = createDomTestEnv();
  const mem = new MockScMemory();
  const kb = seedActionKb(mem);
  const scheduler = new FakeScheduler();
  try {
    const controller = new EditorController(createDocument(), { surfaceWidth: 1000, surfaceHeight: 700 });
    const toasts: string[] = [];
    let latestOstis: UseOstisSyncMod.OstisSyncController | null = null;
    let renderCount = 0;

    function HookHost() {
      renderCount++;
      const ostis = useOstisSync(controller, (m) => toasts.push(m), {
        webSocketFactory: mem.createWebSocketFactory(),
        scheduler,
        establishSessionMarker: false,
        transportOptions: { maxReconnectAttempts: 2, reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 50 },
        initialEndpointUrl: 'ws://mock:8090',
        initialWorkspaceIdtf: 'ostis_studio_workspace',
      });
      latestOstis = ostis;
      return createElement('div', null, ostis.status);
    }

    const mounted = env.mountReact(createElement(HookHost));
    await act(async () => {
      assert.equal(await latestOstis!.connect(), true);
    });

    // O1 React stability: 15 pan/zoom/select calls produce 0 extra renders & identical pendingDelta reference!
    const rendersBeforePan = renderCount;
    const pendingRefBeforePan = latestOstis!.pendingDelta;
    act(() => {
      for (let i = 0; i < 15; i++) {
        const vp = controller.getViewport();
        controller.setViewport({ ...vp, panX: vp.panX + 5, panY: vp.panY + 5, zoom: vp.zoom * 1.01 });
      }
      controller.select([]);
    });
    await flushAsync(4);
    assert.equal(
      renderCount,
      rendersBeforePan,
      'O1: pure pan/zoom/select must cause 0 React re-renders of useOstisSync',
    );
    assert.equal(Object.is(latestOstis!.pendingDelta, pendingRefBeforePan), true);

    // Push two precious nodes (`p1`, `p2`).
    act(() => {
      controller.executeCommand(
        new AddElementCommand(
          buildNode(controller.getDocument(), { scType: ScType.ConstNode.value, systemIdtf: 'precious_1' }, 'p1'),
        ),
      );
      controller.executeCommand(
        new AddElementCommand(
          buildNode(controller.getDocument(), { scType: ScType.ConstNode.value, systemIdtf: 'precious_2' }, 'p2'),
        ),
      );
    });
    await act(async () => {
      assert.equal(await latestOstis!.pushNow(), true);
    });
    const preciousAddr1 = controller.getDocument().elements.get('p1')!.scAddr!;
    assert.ok(preciousAddr1 > 0 && mem.has(preciousAddr1));

    // C2 + m4: Switch to Live mode, delete `p1` (schedules 450 ms timer via FakeScheduler),
    // then immediately invoke `pullWorkspace('replace')` -> timer MUST be cancelled and `p1` MUST survive in sc-memory!
    act(() => {
      latestOstis!.setSyncMode('live');
    });
    const delaysBeforeLive = scheduler.recordedDelays.length;
    act(() => {
      controller.executeCommand(createDeleteCommand(controller.getDocument(), ['p1']));
    });
    assert.ok(
      scheduler.recordedDelays.slice(delaysBeforeLive).includes(450),
      'm4: live debounce timer must use injected FakeScheduler (450 ms)',
    );
    await act(async () => {
      assert.equal(await latestOstis!.pullWorkspace('replace'), true);
      await scheduler.advanceBy(1_000);
    });
    assert.equal(mem.has(preciousAddr1), true, 'C2: replace-pull must cancel live timer so precious_1 is NOT deleted');
    assert.ok(
      [...controller.getDocument().elements.values()].some((e) => e.scAddr === preciousAddr1),
      'C2: precious_1 must be restored onto canvas by pullWorkspace(replace)',
    );

    // C5 + O2: In manual mode, locally delete `p2` (-1) and add unsynced `local_new` (+1), then merge-pull neighborhood.
    // `pendingDelta` MUST still report +1 and -1 (locally deleted `p2` stays tracked, unsynced `local_new` stays pending).
    act(() => {
      latestOstis!.setSyncMode('manual');
      const p2Id = [...controller.getDocument().elements.values()].find((e) => e.systemIdtf === 'precious_2')!.id;
      controller.executeCommand(createDeleteCommand(controller.getDocument(), [p2Id]));
      controller.executeCommand(
        new AddElementCommand(
          buildNode(
            controller.getDocument(),
            { scType: ScType.ConstNode.value, systemIdtf: 'local_unsynced_c5' },
            'u1',
          ),
        ),
      );
    });
    await flushAsync(4);
    assert.equal(latestOstis!.pendingDelta.created, 1);
    assert.equal(latestOstis!.pendingDelta.deleted, 1);

    await act(async () => {
      assert.equal(await latestOstis!.pullNeighborhood(kb.neighborConcept, 50, 'merge'), true);
    });
    assert.equal(latestOstis!.pendingDelta.created, 1, 'C5: unsynced local node must stay +1 after merge pull');
    assert.equal(latestOstis!.pendingDelta.deleted, 1, 'C5: locally deleted bound node must stay -1 after merge pull');

    // C7: Enqueue deferred delta during active gesture, then execute `pullWorkspace('replace')` ->
    // stale deferred delta must NEVER leak onto replaced doc either during replace OR when gesture finishes!
    const wsAddr = mem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
    const staleNode = mem.seedKeynode('stale_deferred_c7', ScType.ConstNode);
    act(() => {
      controller.setGesture({
        mode: 'drag',
        pointerId: 1,
        startScreen: { x: 0, y: 0 },
        lastScene: { x: 0, y: 0 },
        moved: true,
        targets: [],
        mergeKey: 'drag-c7',
        tappedId: null,
      });
    });
    mem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, staleNode);
    await scheduler.advanceBy(200);
    await flushAsync(10);
    // Delete `staleNode` from workspace on server before replace-pull so the clean workspace does NOT have it!
    await mem.deleteElements([staleNode]);
    await act(async () => {
      assert.equal(await latestOstis!.pullWorkspace('replace'), true);
    });
    // End gesture -> deferred buffer must have been cleared by replace!
    act(() => {
      controller.setGesture(null);
      controller.notify();
    });
    await flushAsync(6);
    assert.equal(
      [...controller.getDocument().elements.values()].some((e) => e.systemIdtf === 'stale_deferred_c7'),
      false,
      'C7: stale pre-replace deferred delta must NOT leak into freshly replaced document',
    );

    await act(async () => {
      await latestOstis!.disconnect();
    });
    mounted.unmount();
    await flushAsync(6);
    assert.equal(scheduler.pendingCount, 0, 'm4: 0 leaked FakeScheduler timers after unmount');
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('Red-Team C3, C6 & C8: local doc switch during reconnecting pauses workspace & clears extra watches, terminal error + fresh server reconnect protects victim node, server_restarted reset, and pagehide disconnect', async () => {
  const env = createDomTestEnv();
  let activeMem = new MockScMemory();
  seedActionKb(activeMem);
  const extraStruct = activeMem.seedKeynode('extra_struct_alpha', ScType.ConstNodeStructure);
  const extraMember = activeMem.seedKeynode('extra_member_1', ScType.ConstNode);
  activeMem.seedEdge(ScType.ConstPermPosArc, extraStruct, extraMember);

  const scheduler = new FakeScheduler();
  let rejectAllSockets = false;
  try {
    const controller = new EditorController(createDocument(), { surfaceWidth: 1000, surfaceHeight: 700 });
    const toasts: string[] = [];
    let latestOstis: UseOstisSyncMod.OstisSyncController | null = null;

    function SessionHarness() {
      const ostis = useOstisSync(controller, (m) => toasts.push(m), {
        webSocketFactory: (url) => {
          if (rejectAllSockets) throw new Error('Simulated connection refused');
          return activeMem.createWebSocketFactory()(url);
        },
        scheduler,
        establishSessionMarker: false,
        transportOptions: { maxReconnectAttempts: 2, reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 50 },
        initialEndpointUrl: 'ws://mock:8090',
        initialWorkspaceIdtf: 'ostis_studio_workspace',
      });
      latestOstis = ostis;
      return createElement('div', null, ostis.status);
    }

    const mounted = env.mountReact(createElement(SessionHarness));
    await act(async () => {
      assert.equal(await latestOstis!.connect(), true);
      assert.equal(await latestOstis!.pullStructure(extraStruct, 'replace'), true);
    });
    act(() => {
      latestOstis!.setSyncMode('live');
    });

    // C3 + C8: Drop network into `'reconnecting'`, then open a brand-new local `.scs` document!
    act(() => {
      activeMem.simulateNetworkDrop(1006, 'brief outage');
    });
    await waitUntil(() => latestOstis!.status === 'reconnecting');

    const localDoc = createDocument();
    const localNode = buildNode(localDoc, { scType: ScType.ConstNode.value, systemIdtf: 'my_local_scs_only' }, 'loc_1');
    localDoc.elements.set(localNode.id, localNode);
    act(() => {
      controller.loadDocument(localDoc);
    });
    assert.equal(latestOstis!.syncMode, 'manual', 'C3: opening local doc while reconnecting must drop live -> manual');

    // Reconnect finishes -> remote mutations in old extraStruct AND workspace must NOT leak into localDoc!
    await act(async () => {
      await scheduler.advanceBy(1_500);
    });
    await waitUntil(() => latestOstis!.status === 'connected');
    const wsAddr = activeMem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);
    const foreignExtra = activeMem.seedKeynode('foreign_from_old_struct', ScType.ConstNode);
    const foreignWs = activeMem.seedKeynode('foreign_from_workspace', ScType.ConstNode);
    activeMem.emitExternalCreateEdge(ScType.ConstPermPosArc, extraStruct, foreignExtra);
    activeMem.emitExternalCreateEdge(ScType.ConstPermPosArc, wsAddr, foreignWs);
    await act(async () => {
      await scheduler.advanceBy(500);
    });
    await flushAsync(8);
    const localIdtfs = [...controller.getDocument().elements.values()].map((e) => e.systemIdtf);
    assert.deepEqual(
      localIdtfs,
      ['my_local_scs_only'],
      'C8: neither old extraWatchedStructures nor paused workspace may pollute local document',
    );

    // Push `my_local_scs_only` -> binds @scAddr and resumes workspace sync!
    await act(async () => {
      assert.equal(await latestOstis!.pushNow(), true);
    });
    const boundAddr = controller.getDocument().elements.get('loc_1')!.scAddr!;
    assert.ok(boundAddr > 0);

    // C6: Exhaust all reconnect attempts -> terminal `'error'` state MUST unbind `@scAddr`, drop Live -> Manual,
    // and reconnect to a fresh rebuilt sc-memory at the SAME URL must NEVER delete an unrelated live victim node!
    act(() => {
      latestOstis!.setSyncMode('live');
    });
    rejectAllSockets = true;
    act(() => {
      activeMem.simulateNetworkDrop(1006, 'server dead');
    });
    for (let i = 0; i < 15 && latestOstis!.status !== 'error'; i++) {
      await act(async () => {
        await scheduler.advanceBy(60_000);
      });
    }
    assert.equal(latestOstis!.status, 'error', 'C6: exhausting reconnects must enter terminal error state');
    assert.equal(
      controller.getDocument().elements.get('loc_1')?.scAddr,
      undefined,
      'C6: terminal error state must immediately unbind stale @scAddr on canvas',
    );
    assert.equal(latestOstis!.syncMode, 'manual', 'C6: terminal error state must drop Live Sync back to manual');
    assert.equal(latestOstis!.boundCount, 0);

    // Swap in a fresh server at the SAME URL where `boundAddr` belongs to a live unrelated victim node!
    const freshMem = new MockScMemory();
    seedActionKb(freshMem);
    while (!freshMem.has(boundAddr)) {
      freshMem.seedNode(ScType.ConstNodeClass);
    }
    activeMem = freshMem;
    rejectAllSockets = false;
    await act(async () => {
      assert.equal(await latestOstis!.connect(), true);
    });
    act(() => {
      controller.executeCommand(createDeleteCommand(controller.getDocument(), ['loc_1']));
    });
    await act(async () => {
      await latestOstis!.pushNow();
    });
    assert.equal(
      freshMem.has(boundAddr),
      true,
      'C6: deleting old node after terminal error + same-URL reconnect MUST NOT erase victim in fresh sc-memory',
    );

    // Also test `pagehide` cleanly disconnects without leaking!
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await waitUntil(() => latestOstis!.status === 'disconnected');
    assert.equal(latestOstis!.status, 'disconnected', 'pagehide must disconnect cleanly');

    mounted.unmount();
    await flushAsync(6);
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});

test('Red-Team C6 exact fresh-server victim protection, M3/M4/M5/M7/M10/M11, m3/m5/m7, and Rule 2 UI boundaries', async () => {
  const env = createDomTestEnv();
  // Start with a fresh MockScMemory that has 0 action subclasses (testing M5 empty state).
  let currentMem = new MockScMemory();
  currentMem.seedKeynode('action', ScType.ConstNodeClass);
  currentMem.seedKeynode('information_action', ScType.ConstNodeClass);
  const actInit = currentMem.seedKeynode('action_initiated', ScType.ConstNodeClass);
  const actFin = currentMem.seedKeynode('action_finished', ScType.ConstNodeClass);
  const actOk = currentMem.seedKeynode('action_finished_successfully', ScType.ConstNodeClass);
  currentMem.seedKeynode('action_finished_unsuccessfully', ScType.ConstNodeClass);
  currentMem.seedKeynode('action_finished_with_error', ScType.ConstNodeClass);
  const nrelRes = currentMem.seedKeynode('nrel_result', ScType.ConstNodeNonRole);
  currentMem.seedKeynode('rrel_1', ScType.ConstNodeRole);
  currentMem.seedKeynode('rrel_2', ScType.ConstNodeRole);
  currentMem.seedKeynode('rrel_3', ScType.ConstNodeRole);
  currentMem.seedKeynode('ostis_studio_workspace', ScType.ConstNodeStructure);

  // Seed an action class WITHOUT nrel_inclusion so listActionClasses returns [] (M5),
  // AND make nrel_result point to an address that fails pull to populate `warnings` (M5)!
  currentMem.seedKeynode('action_manual_only', ScType.ConstNodeClass);
  const manualResStruct = currentMem.seedNode(ScType.ConstNodeStructure);
  const manualResNode = currentMem.seedKeynode('manual_agent_node', ScType.ConstNode);
  currentMem.seedEdge(ScType.ConstPermPosArc, manualResStruct, manualResNode);

  // Also test BusyActionTracker (M3) directly.
  const tracker = new projStateMod.BusyActionTracker();
  const seenBusy: Array<UseOstisSyncMod.OstisBusyAction | null> = [];
  const endAction = tracker.begin('action', (b) => seenBusy.push(b));
  const endPush = tracker.begin('push', (b) => seenBusy.push(b));
  endPush();
  assert.equal(tracker.current, 'action', 'M3: completing push must NOT clear ongoing action busy state');
  endAction();
  assert.equal(tracker.current, null);

  try {
    const controller = new EditorController(createDocument(), { surfaceWidth: 1000, surfaceHeight: 700 });
    const toasts: string[] = [];
    let latestOstis: UseOstisSyncMod.OstisSyncController | null = null;

    function FullPanelHarness() {
      const [tab, setTab] = useState<'inspector' | 'scs' | 'ostis' | 'spec'>('ostis');
      const ostis = useOstisSync(controller, (m) => toasts.push(m), {
        webSocketFactory: (url) => currentMem.createWebSocketFactory()(url),
        establishSessionMarker: false,
        initialEndpointUrl: 'ws://mock:8090',
        initialWorkspaceIdtf: 'ostis_studio_workspace',
      });
      latestOstis = ostis;
      return createElement(InspectorPanel, {
        controller,
        theme: LIGHT_THEME,
        activeTab: tab,
        onChangeTab: setTab,
        onClose: () => {},
        onDownloadScs: () => {},
        ostis,
        onToast: (m) => toasts.push(m),
      });
    }

    const mounted = env.mountReact(createElement(FullPanelHarness));
    const root = mounted.container;
    const findBtn = (needle: string): HTMLButtonElement | undefined =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(needle));

    // m7: Submit connection <form> via Enter/submit event -> connects!
    const connForm = root.querySelector<HTMLFormElement>('section[aria-label="Подключение к базе знаний"] form')!;
    assert.ok(connForm !== null, 'm7: OstisConnectionCard must wrap URL/workspace inputs in a <form>');
    act(() => {
      connForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await waitUntil(() => latestOstis!.status === 'connected');

    // M4: Invalid workspaceIdtf shows inline alert and disables Push/Pull; empty workspaceIdtf uses DEFAULT_WORKSPACE_IDTF for BOTH Push & Pull!
    const wsInput = root.querySelector<HTMLInputElement>('input[placeholder="ostis_studio_workspace"]')!;
    changeControlValue(wsInput, 'плохой id');
    assert.match(
      root.querySelector('.ostis-field-error')?.textContent ?? '',
      /Допустимы только латинские буквы/,
      'M4: invalid workspaceIdtf must show inline validation error',
    );
    assert.equal(findBtn('Загрузить')?.disabled, true, 'M4: Pull must be disabled when workspaceIdtf is invalid');
    // M4 consistency: mini-status Push button on sub-tabs must also be disabled when workspaceIdtf is invalid!
    act(() => {
      controller.executeCommand(
        new AddElementCommand(
          buildNode(controller.getDocument(), { scType: ScType.ConstNode.value, systemIdtf: 'tmp_m4_check' }, 'tmp_m4'),
        ),
      );
    });
    clickElement(
      [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === 'Поиск БЗ')!,
    );
    assert.equal(
      findBtn('Отправить')?.disabled,
      true,
      'M4: mini-status Push button on sub-tab must be disabled when workspaceIdtf is invalid',
    );
    clickElement([...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === 'Всё')!);
    act(() => {
      controller.executeCommand(createDeleteCommand(controller.getDocument(), ['tmp_m4']));
    });

    const wsInputAfterTab = root.querySelector<HTMLInputElement>('input[placeholder="ostis_studio_workspace"]')!;
    changeControlValue(wsInputAfterTab, '');
    assert.equal(root.querySelector('.ostis-field-error'), null);
    act(() => {
      controller.executeCommand(
        new AddElementCommand(
          buildNode(
            controller.getDocument(),
            {
              scType: ScType.ConstNodeClass.value,
              systemIdtf: 'default_ws_node',
              mainIdtfs: { lang_ru: 'Узел области' },
            },
            'ws_n1',
          ),
        ),
      );
    });
    await waitUntil(() => findBtn('Отправить (+1)') !== undefined);
    clickElement(findBtn('Отправить (+1)')!);
    await waitUntil(() => (controller.getDocument().elements.get('ws_n1')?.scAddr ?? 0) > 0);
    const pushedAddr = controller.getDocument().elements.get('ws_n1')!.scAddr!;
    // m3: lastSyncedAt displayed as "Синхронизировано в HH:MM:SS"!
    assert.match(
      root.querySelector('.ostis-sync-time')?.textContent ?? '',
      /Синхронизировано в \d{2}:\d{2}:\d{2}/,
      'm3: OstisConnectionCard must display lastSyncedAt as HH:MM:SS',
    );
    // M4: Pull with empty workspaceIdtf MUST find the node we just pushed (no orphan nodes!).
    await act(async () => {
      assert.equal(await latestOstis!.pullWorkspace('replace'), true);
    });
    assert.ok(
      [...controller.getDocument().elements.values()].some((e) => e.scAddr === pushedAddr),
      'M4: empty workspaceIdtf must use DEFAULT_WORKSPACE_IDTF consistently for both Push and Pull',
    );
    const canonicalId = [...controller.getDocument().elements.values()].find((e) => e.scAddr === pushedAddr)!.id;

    // m5: Create a `visualAliasOfId` clone of canonical node -> Inspector chip, "Окрестность", and "С холста" must resolve canonical @scAddr + label!
    const cloneNode = buildNode(
      controller.getDocument(),
      { scType: ScType.ConstNodeClass.value, pos: { x: 250, y: 250 }, visualAliasOfId: canonicalId },
      'clone_1',
    );
    act(() => {
      controller.executeCommand(new AddElementCommand(cloneNode));
      controller.select(['clone_1']);
    });
    clickElement(
      [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === 'Свойства')!,
    );
    assert.equal(
      root.querySelector('.scaddr-chip')?.textContent,
      `@${pushedAddr}`,
      'm5: visualAliasOfId clone must display canonical @scAddr chip in InspectorPanel',
    );
    assert.ok(findBtn('Окрестность') !== undefined, 'm5: visualAliasOfId clone must expose Окрестность button');

    // Switch back to БЗ tab: M5 empty list feedback + m3 arg label + Rule 2 boundaries (timeoutSec <1 / >300 / NaN, max 3 args, remove rrel_2)!
    clickElement(
      [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent?.includes('БЗ'))!,
    );
    clickElement(findBtn('Список')!);
    await waitUntil(() => (root.textContent ?? '').includes('В базе знаний не найдено подклассов'));
    assert.match(
      root.textContent ?? '',
      /В базе знаний не найдено подклассов/,
      'M5: empty actionClasses must show feedback',
    );

    // Fill rrel_1 from selected visual clone -> canonical @scAddr + m3 label shown!
    clickElement(findBtn('С холста')!);
    const rrel1Input = root.querySelector<HTMLInputElement>('input[aria-label="Аргумент rrel_1"]')!;
    assert.equal(rrel1Input.value, `@${pushedAddr}`, 'm5: "С холста" on visual clone must fill canonical @scAddr');
    assert.match(
      root.querySelector('.ostis-arg-label')?.textContent ?? '',
      /Узел области/,
      'm3: ActionArgDraft.label must be displayed next to @scAddr',
    );

    // Boundary: max 3 args & remove middle rrel_2.
    clickElement(findBtn('+ Добавить rrel_2')!);
    clickElement(findBtn('+ Добавить rrel_3')!);
    assert.equal(findBtn('+ Добавить rrel_4'), undefined, 'Rule 2: max 3 rrel arguments');
    changeControlValue(root.querySelector<HTMLInputElement>('input[aria-label="Аргумент rrel_3"]')!, 'action');
    clickElement(root.querySelector<HTMLButtonElement>('button[aria-label="Удалить аргумент rrel_2"]')!);
    assert.equal(root.querySelector<HTMLInputElement>('input[aria-label="Аргумент rrel_2"]')!.value, 'action');

    // Boundary: timeoutSec < 1, > 300, NaN rejected inline, and editing timeoutSec clears validationError (M5)!
    const actionInput = root.querySelector<HTMLInputElement>('input[placeholder*="action_search"]')!;
    changeControlValue(actionInput, 'action_manual_only');
    const timeoutInput = root.querySelector<HTMLInputElement>('.ostis-timeout-field input')!;
    for (const badSec of ['0', '301', 'abc']) {
      changeControlValue(timeoutInput, badSec);
      clickElement(findBtn('Запустить агент')!);
      assert.match(
        root.querySelector('section[aria-label="Запуск sc-агентов"] [role="alert"]')?.textContent ?? '',
        /от 1 до 300/,
        `Rule 2: timeoutSec=${badSec} must be rejected`,
      );
    }
    changeControlValue(timeoutInput, '15');
    assert.equal(
      root.querySelector('section[aria-label="Запуск sc-агентов"] [role="alert"]'),
      null,
      'M5: changing timeoutSec must clear validationError',
    );

    // M7 + M11: Edit SCs template & switch sub-tabs AND main tabs (`БЗ -> Свойства -> БЗ`) -> drafts MUST survive!
    clickElement(findBtn('Поиск по шаблону')!);
    const tplArea = root.querySelector<HTMLTextAreaElement>('textarea.ostis-mono-textarea')!;
    changeControlValue(tplArea, 'ostis_studio_workspace _-> _custom_draft;;');
    clickElement(
      [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === 'Агенты')!,
    );
    // m7: mini-status displays fallback workspace name (never empty `<code>`) when workspaceIdtf === ''!
    assert.equal(root.querySelector('.ostis-mini-status code')?.textContent, 'ostis_studio_workspace');
    clickElement(
      [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === 'Свойства')!,
    );
    clickElement(
      [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent?.includes('БЗ'))!,
    );
    clickElement([...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === 'Всё')!);
    assert.equal(
      root.querySelector<HTMLInputElement>('input[placeholder*="action_search"]')!.value,
      'action_manual_only',
      'M7+M11: actionClassInput must survive sub-tab and main-tab switches',
    );
    assert.equal(
      root.querySelector<HTMLInputElement>('input[aria-label="Аргумент rrel_1"]')!.value,
      `@${pushedAddr}`,
      'M7+M11: rrel_1 draft must survive sub-tab and main-tab switches',
    );
    assert.equal(
      root.querySelector<HTMLTextAreaElement>('textarea.ostis-mono-textarea')!.value,
      'ostis_studio_workspace _-> _custom_draft;;',
      'M7+M11: SCs template draft must survive sub-tab and main-tab switches',
    );

    // M2 + M10: Uncheck autoApplyResult, run agent -> NOT auto-applied, then manually click "Добавить на холст"!
    const autoApplyChk = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((c) =>
      c.parentElement?.textContent?.includes('Сразу добавить результат'),
    )!;
    clickElement(autoApplyChk);
    currentMem.onBeforeWireReply = (frame) => {
      const aAddr = extractInitiatedActionAddr(frame, actInit);
      if (aAddr === null) return;
      queueMicrotask(() => {
        const rel = currentMem.seedEdge(ScType.ConstCommonArc, aAddr, manualResStruct);
        currentMem.seedEdge(ScType.ConstPermPosArc, nrelRes, rel);
        currentMem.emitExternalCreateEdge(ScType.ConstPermPosArc, actOk, aAddr);
        currentMem.emitExternalCreateEdge(ScType.ConstPermPosArc, actFin, aAddr);
      });
    };
    // Clear rrel_2 so only rrel_1 is passed.
    clickElement(root.querySelector<HTMLButtonElement>('button[aria-label="Удалить аргумент rrel_2"]')!);
    clickElement(findBtn('Запустить агент')!);
    await waitUntil(() => (root.querySelector('.ostis-result-box')?.textContent ?? '').includes('Выполнено успешно'));
    assert.equal(
      [...controller.getDocument().elements.values()].some((e) => e.systemIdtf === 'manual_agent_node'),
      false,
      'M2: autoApply=false must NOT auto-apply agent result onto canvas',
    );
    const manualApplyBtn = findBtn('Добавить на холст')!;
    assert.equal(manualApplyBtn.disabled, false);
    clickElement(manualApplyBtn);
    await waitUntil(() =>
      [...controller.getDocument().elements.values()].some((e) => e.systemIdtf === 'manual_agent_node'),
    );
    assert.ok(
      [...controller.getDocument().elements.values()].some((e) => e.systemIdtf === 'manual_agent_node'),
      'manual "Добавить на холст" must merge result onto canvas',
    );

    // M5: Action result warnings must be displayed in `.ostis-result-warnings`!
    const brokenLink = currentMem.seedLink(ScType.ConstNodeLink, 'unreadable', 'string');
    currentMem.unreadableLinkAddrs.add(brokenLink);
    currentMem.onBeforeWireReply = (frame) => {
      const aAddr = extractInitiatedActionAddr(frame, actInit);
      if (aAddr === null) return;
      queueMicrotask(() => {
        const rel = currentMem.seedEdge(ScType.ConstCommonArc, aAddr, brokenLink);
        currentMem.seedEdge(ScType.ConstPermPosArc, nrelRes, rel);
        currentMem.emitExternalCreateEdge(ScType.ConstPermPosArc, actOk, aAddr);
        currentMem.emitExternalCreateEdge(ScType.ConstPermPosArc, actFin, aAddr);
      });
    };
    clickElement(findBtn('Запустить агент')!);
    await waitUntil(() => root.querySelector('.ostis-result-warnings') !== null);
    assert.match(
      root.querySelector('.ostis-result-warnings')?.textContent ?? '',
      /not a link|InvalidParams|could not read|Could not read|link/i,
      'M5: lastResult.warnings must be rendered in OstisActionRunner UI',
    );

    // M7: Search queryInput is cleared on disconnect!
    const searchInput = root.querySelector<HTMLInputElement>('input[aria-label="Поиск понятий в базе знаний"]')!;
    changeControlValue(searchInput, 'Узел области');
    assert.equal(searchInput.value, 'Узел области');

    // C6: Simulate fatal disconnect / fresh server restart at the SAME URL where `pushedAddr` belongs to a victim node!
    await act(async () => {
      await latestOstis!.disconnect();
    });
    assert.equal(
      root.querySelector<HTMLInputElement>('input[aria-label="Поиск понятий в базе знаний"]')!.value,
      '',
      'M7: disconnect must clear Explorer queryInput draft',
    );

    // Swap in a fresh MockScMemory with a brand-new unrelated live victim node allocated at `pushedAddr`!
    const freshMem = new MockScMemory();
    seedActionKb(freshMem);
    while (!freshMem.has(pushedAddr)) {
      freshMem.seedNode(ScType.ConstNodeClass);
    }
    assert.equal(freshMem.has(pushedAddr), true);
    currentMem = freshMem;

    // Reconnect to the SAME URL and delete local node -> victim at `pushedAddr` in freshMem MUST remain alive!
    await act(async () => {
      assert.equal(await latestOstis!.connect(), true);
    });
    assert.equal(
      controller.getDocument().elements.get(canonicalId)?.scAddr,
      undefined,
      'C6: reconnecting to same URL after session loss must leave 0 stale @scAddr bound',
    );
    act(() => {
      controller.executeCommand(createDeleteCommand(controller.getDocument(), [canonicalId]));
    });
    await act(async () => {
      await latestOstis!.pushNow();
    });
    assert.equal(
      freshMem.has(pushedAddr),
      true,
      'C6: deleting old local node must NEVER erase victim node in fresh sc-memory',
    );

    await act(async () => {
      await latestOstis!.disconnect();
    });
    mounted.unmount();
    await flushAsync(6);
    env.assertNoLeaks();
  } finally {
    env.dispose();
  }
});
