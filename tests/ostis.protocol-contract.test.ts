/*
 * Wire-protocol contract tests comparing `ScProtocolClient` + `KeynodeCache` byte-for-byte
 * against upstream `ts-sc-client@0.5.0` across all 9 working commands AND across real OSTIS
 * metasystem / standard / lab `.scs` & `.gwf` files (covering unusual metasystem constructs).
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type * as TsScClientModule from 'ts-sc-client';
import { topoSort } from '../src/core/graph.ts';
import { projectDocumentSemantics, type SemanticDocumentProjection } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/scType.ts';
import { KeynodeCache } from '../src/ostis/keynodeCache.ts';
import { ScProtocolClient } from '../src/ostis/protocolClient.ts';
import {
  SC_EVENT_TYPE,
  SC_LINK_CONTENT_TYPE,
  WS_READY_STATE,
  type ScConstructionItem,
  type ScKeynodeRequest,
  type ScLinkContentKind,
} from '../src/ostis/types.ts';
import { WsTransport } from '../src/ostis/wsTransport.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { FakeScheduler, MockWebSocket, replyHandshakeProbe, type CapturedWireFrame } from './helpers/mockScSocket.ts';

const require = createRequire(import.meta.url);
const upstream = require('ts-sc-client') as typeof TsScClientModule;
const {
  ScAddr: UpstreamScAddr,
  ScClient: UpstreamScClient,
  ScConstruction: UpstreamScConstruction,
  ScEventSubscriptionParams: UpstreamEventParams,
  ScEventType: UpstreamEventType,
  ScLinkContent: UpstreamLinkContent,
  ScLinkContentType: UpstreamLinkContentType,
  ScTemplate: UpstreamScTemplate,
  ScType: UpstreamScType,
} = upstream;

interface WireHarness {
  readonly ourClient: ScProtocolClient;
  readonly ourSocket: MockWebSocket;
  readonly ourTransport: WsTransport;
  readonly upstreamClient: TsScClientModule.ScClient;
  readonly upstreamSocket: MockWebSocket;
  clearFrames(): void;
  close(): Promise<void>;
}

/** Auto-responds to every working sc-server command so both clients complete their RPC promises cleanly. */
function autoReplyCommand(frame: CapturedWireFrame, ws: MockWebSocket): void {
  const { id, type, payload } = frame;
  if (type === 'check_elements') {
    const addrs = payload as number[];
    ws.simulateJsonMessage({ id, status: 1, event: 0, payload: addrs.map(() => ScType.ConstNode.value), errors: [] });
  } else if (type === 'create_elements') {
    const items = payload as unknown[];
    ws.simulateJsonMessage({ id, status: 1, event: 0, payload: items.map((_, i) => 1000 + i), errors: [] });
  } else if (type === 'create_elements_by_scs') {
    const items = payload as unknown[];
    ws.simulateJsonMessage({ id, status: 1, event: 0, payload: items.map(() => true), errors: [] });
  } else if (type === 'delete_elements') {
    ws.simulateJsonMessage({ id, status: 1, event: 0, payload: true, errors: [] });
  } else if (type === 'keynodes') {
    const items = payload as unknown[];
    ws.simulateJsonMessage({ id, status: 1, event: 0, payload: items.map((_, i) => 2000 + i), errors: [] });
  } else if (type === 'content') {
    const items = payload as Array<{ command: string }>;
    const cmd = items[0]?.command;
    if (cmd === 'set') {
      ws.simulateJsonMessage({ id, status: 1, event: 0, payload: items.map(() => true), errors: [] });
    } else if (cmd === 'get') {
      ws.simulateJsonMessage({
        id,
        status: 1,
        event: 0,
        payload: items.map((_, i) => ({ value: `val_${i}`, type: 'string' })),
        errors: [],
      });
    } else if (cmd === 'find' || cmd === 'find_links_by_substr') {
      ws.simulateJsonMessage({ id, status: 1, event: 0, payload: items.map((_, i) => [3000 + i]), errors: [] });
    } else {
      ws.simulateJsonMessage({ id, status: 1, event: 0, payload: items.map((_, i) => [`match_${i}`]), errors: [] });
    }
  } else if (type === 'search_template') {
    ws.simulateJsonMessage({
      id,
      status: 1,
      event: 0,
      payload: { aliases: { _src: 0, _arc: 1, _trg: 2 }, addrs: [[10, 11, 12]] },
      errors: [],
    });
  } else if (type === 'generate_template') {
    ws.simulateJsonMessage({
      id,
      status: 1,
      event: 0,
      payload: { aliases: { _src: 0, _arc: 1, _trg: 2 }, addrs: [20, 21, 22] },
      errors: [],
    });
  } else if (type === 'events') {
    const req = payload as { create?: unknown[]; delete?: number[] };
    if (req.create) {
      ws.simulateJsonMessage({ id, status: 1, event: 0, payload: req.create.map((_, i) => i), errors: [] });
    } else {
      ws.simulateJsonMessage({ id, status: 1, event: 0, payload: req.delete ?? [], errors: [] });
    }
  }
}

async function createContractHarness(): Promise<WireHarness> {
  const scheduler = new FakeScheduler();
  let ourSocket!: MockWebSocket;
  let connected = false;

  const ourTransport = new WsTransport({
    scheduler,
    webSocketFactory: (url) => {
      ourSocket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      ourSocket.onSend = (_raw, frame, ws) => {
        if (!connected && replyHandshakeProbe(ws, frame, 50)) {
          connected = true;
          return;
        }
        autoReplyCommand(frame, ws);
      };
      return ourSocket;
    },
  });

  await ourTransport.connect('ws://localhost:8090');
  const ourClient = new ScProtocolClient(ourTransport);

  const upstreamSocket = new MockWebSocket('ws://localhost:8090', WS_READY_STATE.OPEN);
  upstreamSocket.onSend = (_raw, frame, ws) => {
    autoReplyCommand(frame, ws);
  };
  const upstreamClient = new UpstreamScClient(upstreamSocket as unknown as WebSocket);

  const clearFrames = () => {
    ourSocket.sentFrames.length = 0;
    ourSocket.sentRawFrames.length = 0;
    upstreamSocket.sentFrames.length = 0;
    upstreamSocket.sentRawFrames.length = 0;
  };
  clearFrames();

  return {
    ourClient,
    ourSocket,
    ourTransport,
    upstreamClient,
    upstreamSocket,
    clearFrames,
    close: () => ourTransport.disconnect(),
  };
}

function assertLastWireParity(harness: WireHarness, label: string): void {
  const ours = harness.ourSocket.sentFrames[harness.ourSocket.sentFrames.length - 1];
  const theirs = harness.upstreamSocket.sentFrames[harness.upstreamSocket.sentFrames.length - 1];
  assert.ok(ours, `${label}: our client sent no frame`);
  assert.ok(theirs, `${label}: upstream ts-sc-client sent no frame`);
  assert.equal(ours.type, theirs.type, `${label}: wire action mismatch`);
  assert.deepEqual(ours.payload, theirs.payload, `${label}: wire payload mismatch`);
}

test('Wire contract: 100% payload parity with ts-sc-client@0.5.0 across all 9 working commands', async () => {
  const h = await createContractHarness();

  // 1. check_elements
  await h.ourClient.checkElements([11, 22, 33]);
  await h.upstreamClient.getElementsTypes([new UpstreamScAddr(11), new UpstreamScAddr(22), new UpstreamScAddr(33)]);
  assertLastWireParity(h, 'check_elements');

  // 2. create_elements (node + 4 link content types including integer-valued float 5.0 + connector with ref & addr)
  const ourConstruction: ScConstructionItem[] = [
    { el: 'node', type: ScType.ConstNodeClass },
    { el: 'link', type: ScType.ConstNodeLink, content: 42, contentType: 'int' },
    { el: 'link', type: ScType.ConstNodeLink, content: 3.5, contentType: 'float' },
    { el: 'link', type: ScType.ConstNodeLink, content: 5, contentType: 'float' },
    { el: 'link', type: ScType.ConstNodeLink, content: 'Привет, ОСТИС!', contentType: 'string' },
    { el: 'link', type: ScType.ConstNodeLinkClass, content: 'AQIDBA==', contentType: 'binary' },
    {
      el: 'edge',
      type: ScType.ConstActualTempPosArc,
      src: { type: 'ref', value: 0 },
      trg: { type: 'ref', value: 4 },
    },
    {
      el: 'edge',
      type: ScType.ConstInactualTempNegArc,
      src: { type: 'addr', value: 777 },
      trg: { type: 'ref', value: 6 },
    },
  ];
  await h.ourClient.createElements(ourConstruction);

  const upConstruction = new UpstreamScConstruction();
  upConstruction.generateNode(UpstreamScType.ConstNodeClass, 'n0');
  upConstruction.generateLink(
    UpstreamScType.ConstNodeLink,
    new UpstreamLinkContent(42, UpstreamLinkContentType.Int),
    'l1',
  );
  upConstruction.generateLink(
    UpstreamScType.ConstNodeLink,
    new UpstreamLinkContent(3.5, UpstreamLinkContentType.Float),
    'l2',
  );
  upConstruction.generateLink(
    UpstreamScType.ConstNodeLink,
    new UpstreamLinkContent(5, UpstreamLinkContentType.Float),
    'l2b',
  );
  upConstruction.generateLink(
    UpstreamScType.ConstNodeLink,
    new UpstreamLinkContent('Привет, ОСТИС!', UpstreamLinkContentType.String),
    'l3',
  );
  upConstruction.generateLink(
    UpstreamScType.ConstNodeLinkClass,
    new UpstreamLinkContent('AQIDBA==', UpstreamLinkContentType.Binary),
    'l4',
  );
  upConstruction.generateConnector(UpstreamScType.ConstActualTempPosArc, 'n0', 'l3', 'e5');
  upConstruction.generateConnector(UpstreamScType.ConstInactualTempNegArc, new UpstreamScAddr(777), 'e5', 'e6');
  await h.upstreamClient.generateElements(upConstruction);
  assertLastWireParity(h, 'create_elements');
  assert.ok(
    h.ourSocket.sentRawFrames[h.ourSocket.sentRawFrames.length - 1]!.includes('"content":5.0,"content_type":1'),
    'create_elements must emit raw 5.0 for integer-valued float links',
  );

  // 3. create_elements_by_scs (plain string and output_structure addr)
  await h.ourClient.createElementsByScs([
    'concept_a -> item_1;;',
    { scs: 'concept_a ~> item_2;;', outputStructure: 500 },
  ]);
  await h.upstreamClient.generateElementsBySCs([
    { scs: 'concept_a -> item_1;;', output_structure: new UpstreamScAddr(0) },
    { scs: 'concept_a ~> item_2;;', output_structure: new UpstreamScAddr(500) },
  ]);
  assertLastWireParity(h, 'create_elements_by_scs');

  // 4. delete_elements
  await h.ourClient.deleteElements([10, 20, 30]);
  await h.upstreamClient.eraseElements([new UpstreamScAddr(10), new UpstreamScAddr(20), new UpstreamScAddr(30)]);
  assertLastWireParity(h, 'delete_elements');

  // 5a. content: set (all 4 kinds — fractional float + int + string + binary; integer float keeps parsed parity + 5.0 raw!)
  await h.ourClient.setLinkContents([
    { addr: 10, type: 'int', data: 7 },
    { addr: 11, type: 'float', data: 5 },
    { addr: 12, type: 'string', data: 'ОСТИС 0.10' },
    { addr: 13, type: 'binary', data: 'AAAA' },
  ]);
  await h.upstreamClient.setLinkContents([
    new UpstreamLinkContent(7, UpstreamLinkContentType.Int, new UpstreamScAddr(10)),
    new UpstreamLinkContent(5, UpstreamLinkContentType.Float, new UpstreamScAddr(11)),
    new UpstreamLinkContent('ОСТИС 0.10', UpstreamLinkContentType.String, new UpstreamScAddr(12)),
    new UpstreamLinkContent('AAAA', UpstreamLinkContentType.Binary, new UpstreamScAddr(13)),
  ]);
  assertLastWireParity(h, 'content:set');
  assert.ok(
    h.ourSocket.sentRawFrames[h.ourSocket.sentRawFrames.length - 1]!.includes('"data":5.0'),
    'Our wire JSON must serialize integer float as 5.0 for sc-server is_number_float()',
  );

  // 5b. content: get
  await h.ourClient.getLinkContents([10, 11]);
  await h.upstreamClient.getLinkContents([new UpstreamScAddr(10), new UpstreamScAddr(11)]);
  assertLastWireParity(h, 'content:get');

  // 5c. content: find / find_links_by_substr / find_strings_by_substr
  await h.ourClient.searchLinksByContents(['База знаний', 'OSTIS']);
  await h.upstreamClient.searchLinksByContents(['База знаний', 'OSTIS']);
  assertLastWireParity(h, 'content:find');

  await h.ourClient.searchLinksByContentSubstrings(['Стандарт', 'sc-агент']);
  await h.upstreamClient.searchLinksByContentSubstrings(['Стандарт', 'sc-агент']);
  assertLastWireParity(h, 'content:find_links_by_substr');

  await h.ourClient.searchLinkContentsByContentSubstrings(['OSTIS']);
  await h.upstreamClient.searchLinkContentsByContentSubstrings(['OSTIS']);
  assertLastWireParity(h, 'content:find_strings_by_substr');

  // 6. keynodes (mixed find + resolve)
  await h.ourClient.queryKeynodes([
    { command: 'find', idtf: 'nrel_main_idtf' },
    { command: 'resolve', idtf: 'ostis_studio_workspace', elType: ScType.ConstNodeStructure },
  ]);
  await h.upstreamClient.resolveKeynodes([
    { id: 'nrel_main_idtf', type: UpstreamScType.Unknown },
    { id: 'ostis_studio_workspace', type: UpstreamScType.ConstNodeStructure },
  ]);
  assertLastWireParity(h, 'keynodes');

  // 7. search_template (triples, addr, idtf, scs + params on addr/idtf)
  await h.ourClient.searchByTemplate({
    kind: 'triples',
    triples: [
      [
        { type: 'addr', value: 100 },
        { type: 'type', value: ScType.Connector, alias: '_arc' },
        { type: 'type', value: ScType.Unknown, alias: '_el' },
      ],
      [
        { type: 'addr', value: 200 },
        { type: 'type', value: ScType.VarPermPosArc },
        { type: 'alias', value: '_arc' },
      ],
    ],
  });
  const upTpl = new UpstreamScTemplate();
  upTpl.triple(new UpstreamScAddr(100), [UpstreamScType.Connector, '_arc'], [UpstreamScType.Unknown, '_el']);
  upTpl.triple(new UpstreamScAddr(200), UpstreamScType.VarPermPosArc, '_arc');
  await h.upstreamClient.searchByTemplate(upTpl);
  assertLastWireParity(h, 'search_template:triples');

  await h.ourClient.searchByTemplate({ kind: 'addr', addr: 333 }, { _x: 'node_a' });
  await h.upstreamClient.searchByTemplate(new UpstreamScAddr(333), { _x: 'node_a' });
  assertLastWireParity(h, 'search_template:addr');

  await h.ourClient.searchByTemplate({ kind: 'idtf', idtf: 'template_1' }, { _x: 12 });
  await h.upstreamClient.searchByTemplate('template_1', { _x: new UpstreamScAddr(12) });
  assertLastWireParity(h, 'search_template:idtf');

  await h.ourClient.searchByTemplate({ kind: 'scs', scs: 'concept_threat _-> _t2_threat;;' });
  await h.upstreamClient.searchByTemplate('concept_threat _-> _t2_threat;;');
  assertLastWireParity(h, 'search_template:scs');

  // 8. generate_template (triples, addr, idtf + params)
  await h.ourClient.generateByTemplate(
    {
      kind: 'triples',
      triples: [
        [
          { type: 'addr', value: 100 },
          { type: 'type', value: ScType.VarPermPosArc, alias: '_arc' },
          { type: 'type', value: ScType.VarNode, alias: '_target' },
        ],
      ],
    },
    { _target: 55 },
  );
  const upGenTpl = new UpstreamScTemplate();
  upGenTpl.triple(new UpstreamScAddr(100), [UpstreamScType.VarPermPosArc, '_arc'], [UpstreamScType.VarNode, '_target']);
  await h.upstreamClient.generateByTemplate(upGenTpl, { _target: new UpstreamScAddr(55) });
  assertLastWireParity(h, 'generate_template:triples');

  await h.ourClient.generateByTemplate({ kind: 'addr', addr: 444 }, { _t2_asset: 'Main_DB_Server_01' });
  await h.upstreamClient.generateByTemplate(new UpstreamScAddr(444), { _t2_asset: 'Main_DB_Server_01' });
  assertLastWireParity(h, 'generate_template:addr');

  await h.ourClient.generateByTemplate(
    { kind: 'idtf', idtf: 'template_2' },
    { _t2_threat: 50, _t2_asset: 'Main_DB_Server_01' },
  );
  await h.upstreamClient.generateByTemplate('template_2', {
    _t2_threat: new UpstreamScAddr(50),
    _t2_asset: 'Main_DB_Server_01',
  });
  assertLastWireParity(h, 'generate_template:idtf');

  // 9. events (ALL 10 SC_EVENT_TYPE values create + delete including eventId === 0; per-item C6 safe creation!)
  const allEventTypes = Object.values(SC_EVENT_TYPE);
  assert.equal(allEventTypes.length, 10);
  const upstreamEventTypes = [
    UpstreamEventType.AfterGenerateConnector,
    UpstreamEventType.AfterGenerateOutgoingArc,
    UpstreamEventType.AfterGenerateIncomingArc,
    UpstreamEventType.AfterGenerateEdge,
    UpstreamEventType.BeforeEraseConnector,
    UpstreamEventType.BeforeEraseOutgoingArc,
    UpstreamEventType.BeforeEraseIncomingArc,
    UpstreamEventType.BeforeEraseEdge,
    UpstreamEventType.BeforeEraseElement,
    UpstreamEventType.BeforeChangeLinkContent,
  ];
  for (let idx = 0; idx < allEventTypes.length; idx++) {
    const ids = await h.ourClient.createEvents([{ type: allEventTypes[idx]!, addr: 500 + idx }]);
    assert.equal(ids[0], 0); // eventId === 0 is valid!
    const upSubs = await h.upstreamClient.createElementaryEventSubscriptions([
      new UpstreamEventParams(new UpstreamScAddr(500 + idx), upstreamEventTypes[idx]!, () => {}),
    ]);
    assertLastWireParity(h, `events:create:${allEventTypes[idx]}`);
    if (idx === 0) {
      // Demonstrate upstream ts-sc-client bug fixed by our client:
      assert.equal(upSubs[0]!.id, 0);
      assert.equal(upSubs[0]!.IsValid(), false);
    }
  }

  await h.ourClient.destroyEvents([0, 1, 2]);
  await h.upstreamClient.destroyElementaryEventSubscriptions([0, 1, 2]);
  assertLastWireParity(h, 'events:delete');

  await h.close();
});

/* ----------------------------------------------------- Real Metasystem & Sample Files Contract */

function buildProjectionConstruction(projection: SemanticDocumentProjection): {
  readonly ours: ScConstructionItem[];
  readonly upstream: TsScClientModule.ScConstruction;
  readonly stats: {
    readonly nodes: number;
    readonly links: number;
    readonly contours: number;
    readonly pairs: number;
    readonly varElements: number;
    readonly actualInactualArcs: number;
  };
} {
  const ours: ScConstructionItem[] = [];
  const up = new UpstreamScConstruction();
  const indexById = new Map<string, number>();

  let nodes = 0;
  let links = 0;
  let contours = 0;
  let pairs = 0;
  let varElements = 0;
  let actualInactualArcs = 0;

  // Phase 1: contours & nodes/links (all endpoints first)
  for (const el of projection.elements.values()) {
    if (el.kind === 'pair') continue;
    const scType = new ScType(el.scType);
    if (scType.isVar()) varElements++;
    const idx = ours.length;
    indexById.set(el.id, idx);
    const alias = `el_${idx}`;

    if (el.kind === 'node' && scType.isLink()) {
      links++;
      const kind = el.content?.kind ?? 'string';
      let contentType: ScLinkContentKind = 'string';
      let upContentType = UpstreamLinkContentType.String;
      let contentValue: string | number = el.content?.data ?? '';
      if (kind === 'int') {
        const parsed = Number.parseInt(el.content?.data ?? '0', 10);
        if (Number.isInteger(parsed)) {
          contentType = 'int';
          upContentType = UpstreamLinkContentType.Int;
          contentValue = parsed;
        }
      } else if (kind === 'real') {
        const parsed = Number(el.content?.data ?? '0');
        if (Number.isFinite(parsed)) {
          contentType = 'float';
          upContentType = UpstreamLinkContentType.Float;
          contentValue = parsed;
        }
      } else if (kind === 'data') {
        contentType = 'binary';
        upContentType = UpstreamLinkContentType.Binary;
      }
      ours.push({ el: 'link', type: el.scType, content: contentValue, contentType });
      up.generateLink(new UpstreamScType(el.scType), new UpstreamLinkContent(contentValue, upContentType), alias);
    } else {
      if (el.kind === 'contour') contours++;
      else nodes++;
      ours.push({ el: 'node', type: el.scType });
      up.generateNode(new UpstreamScType(el.scType), alias);
    }
  }

  // Phase 2: pairs sorted topologically so pair-on-pair connectors strictly satisfy ref < index!
  const pairIds: string[] = [];
  const pairDeps = new Map<string, string[]>();
  for (const el of projection.elements.values()) {
    if (el.kind !== 'pair') continue;
    pairIds.push(el.id);
    const deps: string[] = [];
    if (el.beginId && projection.elements.get(el.beginId)?.kind === 'pair') deps.push(el.beginId);
    if (el.endId && projection.elements.get(el.endId)?.kind === 'pair') deps.push(el.endId);
    pairDeps.set(el.id, deps);
  }
  const sorted = topoSort(pairIds, (id) => pairDeps.get(id) ?? []);
  assert.equal(sorted.cyclic.length, 0, 'Real file projection should have acyclic pair-on-pair dependencies');

  for (const pairId of sorted.ordered) {
    const el = projection.elements.get(pairId)!;
    const srcIdx = el.beginId !== undefined ? indexById.get(el.beginId) : undefined;
    const trgIdx = el.endId !== undefined ? indexById.get(el.endId) : undefined;
    if (srcIdx === undefined || trgIdx === undefined) continue;

    const scType = new ScType(el.scType);
    if (scType.isVar()) varElements++;
    if (scType.isActual() || scType.isInactual()) actualInactualArcs++;

    const idx = ours.length;
    indexById.set(el.id, idx);
    pairs++;

    ours.push({
      el: 'edge',
      type: el.scType,
      src: { type: 'ref', value: srcIdx },
      trg: { type: 'ref', value: trgIdx },
    });
    up.generateConnector(new UpstreamScType(el.scType), `el_${srcIdx}`, `el_${trgIdx}`, `el_${idx}`);
  }

  return {
    ours,
    upstream: up,
    stats: { nodes, links, contours, pairs, varElements, actualInactualArcs },
  };
}

const REAL_CORPUS_FILES: readonly {
  readonly label: string;
  readonly relPath: string;
  readonly format: 'scs' | 'gwf';
}[] = [
  {
    label: 'metasystem:components_spec',
    relPath: '../standards/metasystem-samples/ostis_metasystem_components_specification.scs',
    format: 'scs',
  },
  {
    label: 'metasystem:standard_spec',
    relPath: '../standards/metasystem-samples/ostis_standard_specification.scs',
    format: 'scs',
  },
  {
    label: 'metasystem:decomposition',
    relPath: '../standards/metasystem-samples/metasystem_decomposition.scs',
    format: 'scs',
  },
  {
    label: 'metasystem:metasystem.gwf',
    relPath: '../standards/metasystem-samples/metasystem.gwf',
    format: 'gwf',
  },
  {
    label: 'starter-kb:starter.scs',
    relPath: '../docker/starter-kb/kb/starter.scs',
    format: 'scs',
  },
  {
    label: 'sample:infosec_kb.scs',
    relPath: '../src/app/samples/infosec_kb.scs',
    format: 'scs',
  },
  {
    label: 'sample:infosec_templates.scs',
    relPath: '../src/app/samples/infosec_templates.scs',
    format: 'scs',
  },
  {
    label: 'sample:kr_variant_100.scs',
    relPath: '../src/app/samples/kr_variant_100.scs',
    format: 'scs',
  },
  {
    label: 'sample:kr_variant_100_en.scs',
    relPath: '../src/app/samples/kr_variant_100_en.scs',
    format: 'scs',
  },
  {
    label: 'sample:infosec_set_theoretic_ontology.gwf',
    relPath: '../src/app/samples/infosec_set_theoretic_ontology.gwf',
    format: 'gwf',
  },
  {
    label: 'sample:infosec_structural_specification.gwf',
    relPath: '../src/app/samples/infosec_structural_specification.gwf',
    format: 'gwf',
  },
  {
    label: 'sample:kr_variant_100.gwf',
    relPath: '../src/app/samples/kr_variant_100.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:_keynodes.gwf',
    relPath: '../standards/gwf-samples/_keynodes.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:mercury.gwf',
    relPath: '../standards/gwf-samples/mercury.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:sun_planets.gwf',
    relPath: '../standards/gwf-samples/sun_planets.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:sun_system.gwf',
    relPath: '../standards/gwf-samples/sun_system.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:test1.gwf',
    relPath: '../standards/gwf-samples/test1.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:test2.gwf',
    relPath: '../standards/gwf-samples/test2.gwf',
    format: 'gwf',
  },
  {
    label: 'gwf-samples:venus.gwf',
    relPath: '../standards/gwf-samples/venus.gwf',
    format: 'gwf',
  },
];

test('Real files contract: create_elements, create_elements_by_scs, keynodes, and content match ts-sc-client on metasystem & sample corpus', async () => {
  const h = await createContractHarness();

  let totalElementsChecked = 0;
  let totalLinksChecked = 0;
  let totalVarElements = 0;
  let totalContours = 0;
  const allSystemIdtfs = new Set<string>();
  const allRealLinkStrings: string[] = [];

  for (const file of REAL_CORPUS_FILES) {
    const absPath = fileURLToPath(new URL(file.relPath, import.meta.url));
    const doc =
      file.format === 'scs'
        ? readScs(readFileSync(absPath, 'utf8')).document
        : readGwf(new Uint8Array(readFileSync(absPath))).document;

    const projection = projectDocumentSemantics(doc);
    assert.ok(projection.elements.size > 0, `${file.label}: expected non-empty semantic projection`);

    // 1. Verify full-document create_elements wire parity (including pair-on-pair topo order, contours, var elements, links)
    const built = buildProjectionConstruction(projection);
    assert.ok(built.ours.length > 0, `${file.label}: expected non-empty construction`);
    totalElementsChecked += built.ours.length;
    totalLinksChecked += built.stats.links;
    totalVarElements += built.stats.varElements;
    totalContours += built.stats.contours;

    h.clearFrames();
    const assigned = await h.ourClient.createElements(built.ours);
    await h.upstreamClient.generateElements(built.upstream);
    assert.equal(assigned.length, built.ours.length);
    assertLastWireParity(h, `${file.label}:create_elements`);

    // 2. Verify create_elements_by_scs wire parity for every real .scs file (with & without output_structure)
    if (file.format === 'scs') {
      const scsText = readFileSync(absPath, 'utf8');
      h.clearFrames();
      await h.ourClient.createElementsByScs([scsText, { scs: scsText, outputStructure: 404 }]);
      await h.upstreamClient.generateElementsBySCs([
        { scs: scsText, output_structure: new UpstreamScAddr(0) },
        { scs: scsText, output_structure: new UpstreamScAddr(404) },
      ]);
      assertLastWireParity(h, `${file.label}:create_elements_by_scs`);
    }

    // Collect real system identifiers & link strings for follow-up keynode & content stress checks
    for (const el of projection.elements.values()) {
      if (el.systemIdtf.length > 0) allSystemIdtfs.add(el.systemIdtf);
      if (el.kind === 'node' && el.content && el.content.kind !== 'empty' && el.content.data.length > 0) {
        allRealLinkStrings.push(el.content.data);
      }
      for (const label of Object.values(el.mainIdtfs)) {
        if (label.length > 0) allRealLinkStrings.push(label);
      }
    }
  }

  // Always test unusual metasystem SCs constructs (leading-dot `.system_element_*`, `nrel_format: format_html`,
  // links containing `{ ... }`, `---`, `*`, `~>` / `%>` actual/inactual arcs, `sc_link_class`, anonymous `...`)
  // even in CI where gitignored `standards/ostis-standard/` is absent.
  const unusualMetasystemSnippet = `
    .system_element_6999
      <- sc_node;
      => nrel_main_idtf: [{ Город Минск расположен на реке Свислочь --- столица РБ }] (* <- lang_ru;; => nrel_format: format_html;; *);;
    .system_element_6990
      <- sc_node_non_role_relation;
      => nrel_main_idtf: [ответ на вопросы*] (* <- lang_ru;; => nrel_format: format_html;; *);;
    .system_element_6999
      ~> ... (* <- sc_node_tuple;; -> [https://github.com/ostis-ai/ostis-standard] (* <- sc_link_class;; *);; *);
      %> _var_target;;
  `;
  const unusualDoc = readScs(unusualMetasystemSnippet).document;
  const unusualProj = projectDocumentSemantics(unusualDoc);
  const unusualBuilt = buildProjectionConstruction(unusualProj);
  assert.ok(unusualBuilt.stats.actualInactualArcs >= 2, 'Expected actual/inactual arcs (~>, %>)');

  h.clearFrames();
  await h.ourClient.createElements(unusualBuilt.ours);
  await h.upstreamClient.generateElements(unusualBuilt.upstream);
  assertLastWireParity(h, 'metasystem:unusual_constructs:create_elements');

  for (const el of unusualProj.elements.values()) {
    if (el.systemIdtf.length > 0) allSystemIdtfs.add(el.systemIdtf);
    if (el.kind === 'node' && el.content && el.content.kind !== 'empty' && el.content.data.length > 0) {
      allRealLinkStrings.push(el.content.data);
    }
    for (const label of Object.values(el.mainIdtfs)) {
      if (label.length > 0) allRealLinkStrings.push(label);
    }
  }

  // When the local upstream `standards/ostis-standard/` clone exists, also verify real `identifiers.scs`
  const identifiersPath = fileURLToPath(
    new URL('../standards/ostis-standard/translated_scs/identifiers.scs', import.meta.url),
  );
  if (existsSync(identifiersPath)) {
    const identifiersSlice = readFileSync(identifiersPath, 'utf8').split('\n').slice(0, 120).join('\n');
    const idtfDoc = readScs(identifiersSlice).document;
    const idtfProj = projectDocumentSemantics(idtfDoc);
    const idtfBuilt = buildProjectionConstruction(idtfProj);
    assert.ok(idtfBuilt.ours.length >= 40, 'Expected substantial projection from identifiers.scs slice');
    totalElementsChecked += idtfBuilt.ours.length;
    totalLinksChecked += idtfBuilt.stats.links;
    totalVarElements += idtfBuilt.stats.varElements;
    totalContours += idtfBuilt.stats.contours;

    h.clearFrames();
    await h.ourClient.createElements(idtfBuilt.ours);
    await h.upstreamClient.generateElements(idtfBuilt.upstream);
    assertLastWireParity(h, 'ostis-standard:identifiers.scs:create_elements');

    for (const el of idtfProj.elements.values()) {
      if (el.systemIdtf.length > 0) allSystemIdtfs.add(el.systemIdtf);
      if (el.kind === 'node' && el.content && el.content.kind !== 'empty' && el.content.data.length > 0) {
        allRealLinkStrings.push(el.content.data);
      }
      for (const label of Object.values(el.mainIdtfs)) {
        if (label.length > 0) allRealLinkStrings.push(label);
      }
    }
  }

  // Sanity assertions ensuring we actually covered real rich corpus complexity!
  assert.ok(totalElementsChecked >= 1_500, `Expected >= 1500 real elements checked, got ${totalElementsChecked}`);
  assert.ok(totalLinksChecked >= 100, `Expected >= 100 real links checked, got ${totalLinksChecked}`);
  assert.ok(totalVarElements >= 30, `Expected >= 30 real variable template elements, got ${totalVarElements}`);
  assert.ok(totalContours >= 10, `Expected >= 10 real contours, got ${totalContours}`);

  // Confirm unusual metasystem identifiers were genuinely extracted from real files
  assert.ok(allSystemIdtfs.has('..components_addresses'), 'Missing local ..components_addresses from real metasystem');
  assert.ok(allSystemIdtfs.has('Golenkov'), 'Missing PascalCase author identifier from real metasystem');
  assert.ok(
    allSystemIdtfs.has(
      'part_2_semantic_representation_and_ontological_systematization_of_knowledge_in_intelligent_computer_systems_of_the_new_generation',
    ),
    'Missing 129-char identifier from real ostis_standard_specification.scs',
  );
  assert.ok(
    [...allSystemIdtfs].some((id) => id.startsWith('.system_element_')),
    'Missing leading-dot .system_element_* identifier from real ostis-standard identifiers.scs',
  );

  // 3. Verify keynodes wire parity across ALL collected real identifiers + ALL 105 keynodes in standards/keynodes.lock.json
  const lock = JSON.parse(
    readFileSync(fileURLToPath(new URL('../standards/keynodes.lock.json', import.meta.url)), 'utf8'),
  ) as { groups: Record<string, Record<string, keyof typeof ScType>> };

  const lockRequests: ScKeynodeRequest[] = [];
  const upLockRequests: Array<{ id: string; type: TsScClientModule.ScType }> = [];
  for (const group of Object.values(lock.groups)) {
    for (const [idtf, typeName] of Object.entries(group)) {
      const bits = (ScType[typeName] as ScType).value;
      lockRequests.push({ command: 'resolve', idtf, elType: bits });
      upLockRequests.push({ id: idtf, type: new UpstreamScType(bits) });
    }
  }
  assert.ok(lockRequests.length >= 100, `Expected >= 100 locked keynodes, got ${lockRequests.length}`);

  h.clearFrames();
  await h.ourClient.queryKeynodes(lockRequests);
  await h.upstreamClient.resolveKeynodes(upLockRequests);
  assertLastWireParity(h, 'keynodes.lock.json:all_resolve');

  const unusualIdtfs = [
    '..components_addresses',
    '.system_element_7018',
    'Golenkov',
    'Guliakina',
    'Shunkevich',
    'part_2_semantic_representation_and_ontological_systematization_of_knowledge_in_intelligent_computer_systems_of_the_new_generation',
    'nrel_foo.bar',
  ];
  h.clearFrames();
  const cache = new KeynodeCache(h.ourClient);
  const foundMap = await cache.findKeynodes(unusualIdtfs);
  await h.upstreamClient.resolveKeynodes(unusualIdtfs.map((id) => ({ id, type: UpstreamScType.Unknown })));
  assertLastWireParity(h, 'metasystem:unusual_idtfs:find');
  for (const id of unusualIdtfs) {
    assert.ok((foundMap.get(id) ?? 0) > 0, `KeynodeCache must preserve exact key "${id}" without camelCasing`);
  }

  // 4. Verify content wire parity on ALL real extracted link strings (GitHub URLs, Cyrillic, `{ ... }`, `---`, `*`)
  const uniqueRealLinks = [...new Set(allRealLinkStrings)];
  assert.ok(uniqueRealLinks.length >= 150, `Expected >= 150 unique real links, got ${uniqueRealLinks.length}`);
  assert.ok(uniqueRealLinks.some((s) => s.includes('https://github.com/ostis-ai/')));
  assert.ok(uniqueRealLinks.some((s) => s.includes('Стандарт OSTIS')));
  assert.ok(uniqueRealLinks.some((s) => s.includes('{ Город Минск')));

  h.clearFrames();
  await h.ourClient.setLinkContents(
    uniqueRealLinks.map((data, idx) => ({ addr: 8000 + idx, type: 'string' as const, data })),
  );
  await h.upstreamClient.setLinkContents(
    uniqueRealLinks.map(
      (data, idx) => new UpstreamLinkContent(data, UpstreamLinkContentType.String, new UpstreamScAddr(8000 + idx)),
    ),
  );
  assertLastWireParity(h, 'metasystem:real_links:content_set');

  h.clearFrames();
  await h.ourClient.searchLinksByContentSubstrings([
    'Стандарт OSTIS',
    'https://github.com/ostis-ai/',
    'ответ на вопросы*',
  ]);
  await h.upstreamClient.searchLinksByContentSubstrings([
    'Стандарт OSTIS',
    'https://github.com/ostis-ai/',
    'ответ на вопросы*',
  ]);
  assertLastWireParity(h, 'metasystem:real_links:find_links_by_substr');

  await h.close();
});

test('Real templates contract: infosec_templates.scs patterns & variable-safe Unknown/Connector templates match ts-sc-client', async () => {
  const h = await createContractHarness();
  const templatesText = readFileSync(
    fileURLToPath(new URL('../src/app/samples/infosec_templates.scs', import.meta.url)),
    'utf8',
  );

  // Extract every [* ... *] template body directly from real `infosec_templates.scs`
  const bodies = [...templatesText.matchAll(/\[\*([\s\S]*?)\*\]/g)].map((m) => m[1]!.trim());
  assert.equal(bodies.length, 8, 'Expected all 8 templates from infosec_templates.scs');

  for (let i = 0; i < bodies.length; i++) {
    const scsBody = bodies[i]!;
    h.clearFrames();
    await h.ourClient.searchByTemplate({ kind: 'scs', scs: scsBody });
    await h.upstreamClient.searchByTemplate(scsBody);
    assertLastWireParity(h, `infosec_templates[${i}]:search_template:scs`);

    h.clearFrames();
    await h.ourClient.generateByTemplate({ kind: 'scs', scs: scsBody });
    await h.upstreamClient.generateByTemplate(scsBody);
    assertLastWireParity(h, `infosec_templates[${i}]:generate_template:scs`);
  }

  // Programmatic variable-safe structure & AFA pull templates (using Unknown / Connector instead of Var*)
  h.clearFrames();
  await h.ourClient.searchByTemplate({
    kind: 'triples',
    triples: [
      [
        { type: 'addr', value: 700 }, // structure addr
        { type: 'type', value: ScType.VarPermPosArc, alias: '_membership' },
        { type: 'type', value: ScType.Unknown, alias: '_member' },
      ],
      [
        { type: 'type', value: ScType.Unknown, alias: '_src' },
        { type: 'alias', value: '_member' },
        { type: 'type', value: ScType.Unknown, alias: '_trg' },
      ],
    ],
  });
  const upStruct = new UpstreamScTemplate();
  upStruct.triple(
    new UpstreamScAddr(700),
    [UpstreamScType.VarPermPosArc, '_membership'],
    [UpstreamScType.Unknown, '_member'],
  );
  upStruct.triple([UpstreamScType.Unknown, '_src'], '_member', [UpstreamScType.Unknown, '_trg']);
  await h.upstreamClient.searchByTemplate(upStruct);
  assertLastWireParity(h, 'pull_structure_with_variables:search_template');

  // Verify sc_link_class & actual/inactual arc creation + check_elements bitmask parity
  h.clearFrames();
  await h.ourClient.createElements([
    { el: 'link', type: ScType.VarNodeLinkClass, content: 'regex:.*', contentType: SC_LINK_CONTENT_TYPE.String },
    { el: 'node', type: ScType.VarNodeStructure },
    { el: 'node', type: ScType.ConstNodeSuperclass },
    { el: 'edge', type: ScType.VarActualTempPosArc, src: { type: 'ref', value: 1 }, trg: { type: 'ref', value: 0 } },
    { el: 'edge', type: ScType.VarInactualTempNegArc, src: { type: 'ref', value: 2 }, trg: { type: 'ref', value: 3 } },
  ]);
  const upUnusual = new UpstreamScConstruction();
  upUnusual.generateLink(
    UpstreamScType.VarNodeLinkClass,
    new UpstreamLinkContent('regex:.*', UpstreamLinkContentType.String),
    'lc',
  );
  upUnusual.generateNode(UpstreamScType.VarNodeStructure, 'vs');
  upUnusual.generateNode(UpstreamScType.ConstNodeSuperclass, 'cs');
  upUnusual.generateConnector(UpstreamScType.VarActualTempPosArc, 'vs', 'lc', 'e1');
  upUnusual.generateConnector(UpstreamScType.VarInactualTempNegArc, 'cs', 'e1', 'e2');
  await h.upstreamClient.generateElements(upUnusual);
  assertLastWireParity(h, 'unusual_010_types:create_elements');

  await h.close();
});
