/*
 * Opt-in live integration smoke tests against a real `ostis/sc-machine:0.10.2` WebSocket server.
 * Skipped automatically unless `OSTIS_LIVE_WS_URL` (e.g. `ws://127.0.0.1:8090`) is set in the environment.
 * Run with: `OSTIS_LIVE_WS_URL=ws://127.0.0.1:8090 node --test tests/ostis.live.smoke.test.ts`
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createBus,
  createContour,
  createDocument,
  createNode,
  createPair,
  NO_PARENT,
  validateDocument,
} from '../src/core/document.ts';
import { topoSort } from '../src/core/graph.ts';
import { computeSemanticDelta, projectDocumentSemantics, type ScMemoryDelta } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/scType.ts';
import { DocumentSessionStore } from '../src/input/documentSessionStore.ts';
import { AuxAddrLedger } from '../src/ostis/auxAddrLedger.ts';
import { GraphPuller } from '../src/ostis/graphPuller.ts';
import { GraphPusher } from '../src/ostis/graphPusher.ts';
import { OstisSyncEngine } from '../src/ostis/index.ts';
import { KeynodeCache, WELL_KNOWN_KEYNODE_TYPES } from '../src/ostis/keynodeCache.ts';
import { ScProtocolClient } from '../src/ostis/protocolClient.ts';
import {
  isValidScEventId,
  SC_EVENT_TYPE,
  ScServerError,
  type ScConstructionItem,
  type ScLinkContentKind,
  type ScWireEventFrame,
  type WebSocketLike,
} from '../src/ostis/types.ts';
import { realignShiftedBatchPayload } from '../src/ostis/wireCodec.ts';
import { WsTransport } from '../src/ostis/wsTransport.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';

const LIVE_WS_URL = process.env['OSTIS_LIVE_WS_URL']?.trim() ?? '';
const SKIP_REASON = LIVE_WS_URL.length > 0 ? false : 'Set OSTIS_LIVE_WS_URL=ws://127.0.0.1:8090 to run live smoke';

function createNodeWebSocket(url: string): WebSocketLike {
  const ws = new WebSocket(url);
  return ws as unknown as WebSocketLike;
}

function createLiveTransport(options?: {
  readonly connectTimeoutMs?: number;
  readonly handshakeIdtf?: string;
  readonly onProtocolError?: (error: ScServerError) => void;
}): WsTransport {
  return new WsTransport({
    webSocketFactory: createNodeWebSocket,
    connectTimeoutMs: options?.connectTimeoutMs,
    handshakeIdtf: options?.handshakeIdtf,
    onProtocolError: options?.onProtocolError,
  });
}

test(
  'Live smoke: rapid handshake race resilience, refused port, and blackhole connectTimeoutMs',
  { skip: SKIP_REASON },
  async () => {
    const protocolErrors: ScServerError[] = [];

    // 1. Rapid 5x connect/disconnect proves handshake probe reliably defeats sc-server OnOpen/OnMessage race
    for (let i = 0; i < 5; i++) {
      const t = createLiveTransport({ onProtocolError: (e) => protocolErrors.push(e) });
      await t.connect(LIVE_WS_URL);
      assert.equal(t.status, 'connected');
      await t.disconnect();
      assert.equal(t.status, 'disconnected');
    }
    assert.equal(protocolErrors.length, 0);

    // 2. Closed/refused port fails cleanly with TRANSPORT_CLOSED
    const refused = createLiveTransport();
    await assert.rejects(
      () => refused.connect('ws://127.0.0.1:1'),
      (err: unknown) =>
        err instanceof ScServerError && (err.code === 'TRANSPORT_CLOSED' || err.code === 'TRANSPORT_TIMEOUT'),
    );
    assert.equal(refused.status, 'error');

    // 3. Silent TCP blackhole (accepts TCP, never sends HTTP 101) triggers connectTimeoutMs instead of hanging!
    const blackholeSockets = new Set<Socket>();
    const server = createServer((sock) => {
      blackholeSockets.add(sock);
      sock.on('close', () => blackholeSockets.delete(sock));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const hanging = createLiveTransport({ connectTimeoutMs: 120 });
      const started = Date.now();
      await assert.rejects(
        () => hanging.connect(`ws://127.0.0.1:${port}`),
        (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_TIMEOUT',
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2_000, `Expected fast connectTimeoutMs abort, took ${elapsed}ms`);
      assert.equal(hanging.status, 'error');
    } finally {
      for (const sock of blackholeSockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test(
  'Live smoke: KeynodeCache read-only find, WELL_KNOWN_KEYNODE_TYPES bitmask parity, and server identity',
  { skip: SKIP_REASON },
  async () => {
    const transport = createLiveTransport();
    await transport.connect(LIVE_WS_URL);
    const client = new ScProtocolClient(transport);
    const cache = new KeynodeCache(client);

    try {
      const core = await cache.prefetchCoreKeynodes();
      assert.ok((core.get('nrel_main_idtf') ?? 0) > 0);
      assert.ok((core.get('nrel_system_identifier') ?? 0) > 0);
      assert.ok((core.get('action_finished') ?? 0) > 0);

      // Every present WELL_KNOWN_KEYNODE_TYPES entry must match live sc-machine ScType bit-for-bit!
      const allKnown = Object.keys(WELL_KNOWN_KEYNODE_TYPES);
      const found = await cache.findKeynodes(allKnown);
      const present = [...found.entries()].filter(([, addr]) => addr > 0);
      assert.ok(present.length >= 35, `Expected >= 35 well-known keynodes in live sc-machine, got ${present.length}`);

      const liveTypes = await client.checkElements(present.map(([, addr]) => addr));
      for (let i = 0; i < present.length; i++) {
        const [idtf] = present[i]!;
        assert.equal(
          liveTypes[i]!.value,
          WELL_KNOWN_KEYNODE_TYPES[idtf],
          `Live ScType mismatch for well-known keynode "${idtf}"`,
        );
      }

      // Read-only find MUST NOT create missing keynodes
      const missingIdtf = `ostis_studio_live_missing_${Date.now()}`;
      assert.equal(await cache.findKeynode(missingIdtf), null);
      assert.equal(await cache.findKeynode(missingIdtf), null);
      assert.equal(cache.getCached(missingIdtf), undefined);

      // verifyServerIdentity succeeds against same live instance
      assert.equal(await cache.verifyServerIdentity(), true);
    } finally {
      await transport.disconnect();
    }
  },
);

test(
  'Live smoke: all 9 protocol commands, 5.0 float, tuple-error realignment, VarNode template pull, and empty generate_template',
  { skip: SKIP_REASON },
  async () => {
    const protocolErrors: ScServerError[] = [];
    const transport = createLiveTransport({ onProtocolError: (e) => protocolErrors.push(e) });
    await transport.connect(LIVE_WS_URL);
    const client = new ScProtocolClient(transport);
    const createdToDelete: number[] = [];

    try {
      const uniqueTag = `OSTIS_LIVE_${Date.now()}`;
      const created = await client.createElements([
        { el: 'node', type: ScType.ConstNodeClass },
        { el: 'node', type: ScType.VarNode },
        { el: 'node', type: ScType.ConstNodeStructure },
        { el: 'link', type: ScType.ConstNodeLink, content: 42, contentType: 'int' },
        { el: 'link', type: ScType.ConstNodeLink, content: 5, contentType: 'float' },
        { el: 'link', type: ScType.ConstNodeLink, content: 0, contentType: 'float' },
        { el: 'link', type: ScType.ConstNodeLink, content: '', contentType: 'string' },
        { el: 'link', type: ScType.ConstNodeLink, content: `Привет ${uniqueTag} { --- } *`, contentType: 'string' },
        { el: 'link', type: ScType.ConstNodeLinkClass, content: 'AQIDBA==', contentType: 'binary' },
        {
          el: 'edge',
          type: ScType.ConstActualTempPosArc,
          src: { type: 'ref', value: 0 },
          trg: { type: 'ref', value: 1 },
        },
        { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 2 }, trg: { type: 'ref', value: 1 } },
        { el: 'edge', type: ScType.VarPermPosArc, src: { type: 'ref', value: 1 }, trg: { type: 'ref', value: 7 } },
      ]);
      createdToDelete.push(...created);

      const [constCls, varNode, structNode, intLink, flt5Link, flt0Link, emptyLink, cyrLink, binLink, actualArc] =
        created as [number, number, number, number, number, number, number, number, number, number];

      // 1. check_elements exact bitmask round-trip
      const checked = await client.checkElements(created);
      assert.equal(checked[0]!.value, ScType.ConstNodeClass.value);
      assert.equal(checked[1]!.value, ScType.VarNode.value);
      assert.equal(checked[8]!.value, ScType.ConstNodeLinkClass.value);
      assert.equal(checked[9]!.value, ScType.ConstActualTempPosArc.value);
      assert.equal(checked[11]!.value, ScType.VarPermPosArc.value);

      // 2. content:get & content:set including integer-valued floats (5 -> 5.0, -0 -> 0.0)
      const linkContents = await client.getLinkContents([intLink, flt5Link, flt0Link, emptyLink, cyrLink, binLink]);
      assert.deepEqual(linkContents, [
        { type: 'int', value: 42 },
        { type: 'float', value: 5 },
        { type: 'float', value: 0 },
        { type: 'string', value: '' },
        { type: 'string', value: `Привет ${uniqueTag} { --- } *` },
        { type: 'string', value: 'AQIDBA==' },
      ]);

      const setRes = await client.setLinkContents([
        { addr: flt5Link, type: 'float', data: 7 },
        { addr: flt0Link, type: 'float', data: -0 },
      ]);
      assert.deepEqual(setRes, [true, true]);
      const updatedFloats = await client.getLinkContents([flt5Link, flt0Link]);
      assert.deepEqual(updatedFloats, [
        { type: 'float', value: 7 },
        { type: 'float', value: 0 },
      ]);

      // 3. LIVE sc-server@0.10.2 tuple-array partial error realignment (`[[1, [...]], [3, [...]]]`)
      const rawPartial = await transport.sendRequest<unknown>('content', undefined, {
        rawPayloadJson: `[${JSON.stringify({ command: 'set', type: 'int', data: 77, addr: intLink })},{"command":"set","type":"float","data":5,"addr":${flt5Link}},${JSON.stringify({ command: 'set', type: 'string', data: `Обновлено ${uniqueTag}`, addr: cyrLink })},{"command":"set","type":"int","data":"bad_int","addr":${intLink}}]`,
      });
      assert.equal(rawPartial.status, false);
      assert.equal(rawPartial.errors.length, 2);
      assert.equal(rawPartial.errors[0]!.ref, 1);
      assert.equal(rawPartial.errors[1]!.ref, 3);
      const realigned = realignShiftedBatchPayload(
        4,
        Array.isArray(rawPartial.payload) ? rawPartial.payload : [],
        rawPartial.errors,
        rawPartial.status,
        (v) => Boolean(v),
      );
      assert.equal(realigned[0]!.ok, true);
      assert.equal(realigned[1]!.ok, false);
      assert.equal(realigned[2]!.ok, true);
      assert.equal(realigned[3]!.ok, false);

      // 4. content:find & substring search
      const foundByExact = await client.searchLinksByContents([`Обновлено ${uniqueTag}`]);
      assert.ok(foundByExact[0]!.includes(cyrLink));
      const foundBySubstr = await client.searchLinksByContentSubstrings([uniqueTag]);
      assert.ok(foundBySubstr[0]!.includes(cyrLink));
      const foundStrings = await client.searchLinkContentsByContentSubstrings([uniqueTag]);
      assert.ok(foundStrings[0]!.includes(`Обновлено ${uniqueTag}`));

      // 5. search_template: 0 matches, VarNode via Unknown, VarPermPosArc via Connector, and AFA
      const emptyMatches = await client.searchByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'addr', value: constCls },
            { type: 'type', value: ScType.VarPermNegArc, alias: '_a' },
            { type: 'type', value: ScType.Unknown, alias: '_x' },
          ],
        ],
      });
      assert.deepEqual(emptyMatches, []);

      const varMembers = await client.searchByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'addr', value: structNode },
            { type: 'type', value: ScType.VarPermPosArc, alias: '_m' },
            { type: 'type', value: ScType.Unknown, alias: '_el' },
          ],
        ],
      });
      assert.ok(varMembers.some((m) => m.addrs[m.aliases['_el']!] === varNode));

      const afaMatches = await client.searchByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'type', value: ScType.Unknown, alias: '_src' },
            { type: 'addr', value: actualArc },
            { type: 'type', value: ScType.Unknown, alias: '_trg' },
          ],
        ],
      });
      assert.equal(afaMatches.length, 1);
      assert.equal(afaMatches[0]!.addrs[afaMatches[0]!.aliases['_src']!], constCls);
      assert.equal(afaMatches[0]!.addrs[afaMatches[0]!.aliases['_trg']!], varNode);

      // 6. generate_template: valid triples AND missing template idtf -> null
      const generated = await client.generateByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'addr', value: constCls },
            { type: 'type', value: ScType.VarPermPosArc, alias: '_arc' },
            { type: 'type', value: ScType.VarNode, alias: '_new' },
          ],
        ],
      });
      assert.ok(generated !== null && generated.addrs.length === 3);
      createdToDelete.push(generated.addrs[generated.aliases['_arc']!]!, generated.addrs[generated.aliases['_new']!]!);

      const missingGen = await client.generateByTemplate({
        kind: 'idtf',
        idtf: `nonexistent_template_${Date.now()}`,
      });
      assert.equal(missingGen, null);

      // 7. create_elements_by_scs with outputStructure & invalid syntax RPC_ERROR with ref
      const scsOk = await client.createElementsByScs([
        { scs: `live_smoke_a_${Date.now()} -> live_smoke_b_${Date.now()};;`, outputStructure: structNode },
      ]);
      assert.deepEqual(scsOk, [true]);

      await assert.rejects(
        () => client.createElementsByScs(['INVALID SYNTAX !!! ;;;;']),
        (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && err.errors[0]?.ref === 0,
      );

      assert.equal(protocolErrors.length, 0);
    } finally {
      if (createdToDelete.length > 0) {
        await client.deleteElements(createdToDelete);
      }
      await transport.disconnect();
    }
  },
);

test(
  'Live smoke: cross-client ScEvent pub/sub (eventId === 0), concurrent mutex, and clean unsubscribe',
  { skip: SKIP_REASON },
  async () => {
    const transportA = createLiveTransport();
    const transportB = createLiveTransport();
    await Promise.all([transportA.connect(LIVE_WS_URL), transportB.connect(LIVE_WS_URL)]);
    const clientA = new ScProtocolClient(transportA);
    const clientB = new ScProtocolClient(transportB);

    const received: ScWireEventFrame[] = [];
    const unsub = clientA.subscribeEvent((frame) => received.push(frame));
    let eventIds: number[] = [];
    let created: number[] = [];

    try {
      created = await clientB.createElements([
        { el: 'node', type: ScType.ConstNode },
        { el: 'node', type: ScType.ConstNode },
        { el: 'link', type: ScType.ConstNodeLink, content: 'initial', contentType: 'string' },
      ]);
      const [nodeA, nodeB, linkA] = created as [number, number, number];

      // Fire 3 concurrent createEvents calls on Client A (serialized internally by eventQueue)
      const [ids1, ids2, ids3] = await Promise.all([
        clientA.createEvents([{ type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: nodeA }]),
        clientA.createEvents([{ type: SC_EVENT_TYPE.BeforeChangeLinkContent, addr: linkA }]),
        clientA.createEvents([{ type: SC_EVENT_TYPE.BeforeEraseElement, addr: nodeB }]),
      ]);
      eventIds = [...ids1, ...ids2, ...ids3];
      assert.equal(eventIds.length, 3);
      assert.ok(
        eventIds.every((id) => isValidScEventId(id)),
        `Expected valid non-negative eventIds (0 is valid on fresh server), got ${JSON.stringify(eventIds)}`,
      );
      assert.equal(new Set(eventIds).size, 3, 'Expected distinct sequential eventIds from serialized eventQueue');

      // Client B performs all 3 mutations
      const [arcAddr] = await clientB.createElements([
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nodeA },
          trg: { type: 'addr', value: nodeB },
        },
      ]);
      await clientB.setLinkContents([{ addr: linkA, type: 'string', data: 'changed' }]);
      await clientB.deleteElements([nodeB]);

      // Wait up to 1s for all 3 live push frames to arrive
      const deadline = Date.now() + 1_000;
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(
        received.some((e) => e.eventId === eventIds[0] && e.subscribedAddr === nodeA && e.connectorAddr === arcAddr),
        `Missing AfterGenerateOutgoingArc event (eventId=${eventIds[0]})`,
      );
      assert.ok(
        received.some((e) => e.eventId === eventIds[1] && e.subscribedAddr === linkA),
        'Missing BeforeChangeLinkContent event',
      );
      assert.ok(
        received.some((e) => e.eventId === eventIds[2] && e.subscribedAddr === nodeB),
        'Missing BeforeEraseElement event',
      );

      // Destroy subscriptions and confirm no further push frames arrive
      await clientA.destroyEvents(eventIds);
      eventIds = [];
      const countAfterDestroy = received.length;
      const [extraArc] = await clientB.createElements([
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nodeA },
          trg: { type: 'addr', value: linkA },
        },
      ]);
      created.push(extraArc!);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(received.length, countAfterDestroy);
    } finally {
      unsub();
      if (eventIds.length > 0) await clientA.destroyEvents(eventIds);
      if (created.length > 0) await clientB.deleteElements(created);
      await Promise.all([transportA.disconnect(), transportB.disconnect()]);
    }
  },
);

test(
  'Live smoke: real metasystem & sample .scs/.gwf files round-trip via createElements + checkElements + getLinkContents',
  { skip: SKIP_REASON },
  async () => {
    const transport = createLiveTransport();
    await transport.connect(LIVE_WS_URL);
    const client = new ScProtocolClient(transport);

    const realFiles: readonly { readonly relPath: string; readonly format: 'scs' | 'gwf' }[] = [
      { relPath: '../standards/metasystem-samples/ostis_metasystem_components_specification.scs', format: 'scs' },
      { relPath: '../standards/metasystem-samples/ostis_standard_specification.scs', format: 'scs' },
      { relPath: '../standards/metasystem-samples/metasystem_decomposition.scs', format: 'scs' },
      { relPath: '../standards/metasystem-samples/metasystem.gwf', format: 'gwf' },
      { relPath: '../src/app/samples/infosec_kb.scs', format: 'scs' },
      { relPath: '../src/app/samples/infosec_templates.scs', format: 'scs' },
      { relPath: '../src/app/samples/kr_variant_100.scs', format: 'scs' },
      { relPath: '../src/app/samples/infosec_set_theoretic_ontology.gwf', format: 'gwf' },
      { relPath: '../standards/gwf-samples/sun_system.gwf', format: 'gwf' },
    ];

    try {
      let totalElements = 0;
      let totalLinks = 0;

      for (const file of realFiles) {
        const absPath = fileURLToPath(new URL(file.relPath, import.meta.url));
        const doc =
          file.format === 'scs'
            ? readScs(readFileSync(absPath, 'utf8')).document
            : readGwf(new Uint8Array(readFileSync(absPath))).document;
        const proj = projectDocumentSemantics(doc);

        const items: ScConstructionItem[] = [];
        const idxById = new Map<string, number>();
        const expectedLinks: Array<{
          readonly idx: number;
          readonly content: string | number;
          readonly kind: ScLinkContentKind;
        }> = [];

        for (const el of proj.elements.values()) {
          if (el.kind === 'pair') continue;
          const scType = new ScType(el.scType);
          const idx = items.length;
          idxById.set(el.id, idx);
          if (el.kind === 'node' && scType.isLink()) {
            const kind = el.content?.kind ?? 'string';
            let contentType: ScLinkContentKind = 'string';
            let content: string | number = el.content?.data ?? '';
            if (kind === 'int' && Number.isSafeInteger(Number.parseInt(content, 10))) {
              contentType = 'int';
              content = Number.parseInt(content, 10);
            } else if (kind === 'real' && Number.isFinite(Number(content))) {
              contentType = 'float';
              content = Number(content);
            } else if (kind === 'data') {
              contentType = 'binary';
            }
            items.push({ el: 'link', type: el.scType, content, contentType });
            expectedLinks.push({ idx, content, kind: contentType });
          } else {
            items.push({ el: 'node', type: el.scType });
          }
        }

        const pairIds: string[] = [];
        const pairDeps = new Map<string, string[]>();
        for (const el of proj.elements.values()) {
          if (el.kind !== 'pair') continue;
          pairIds.push(el.id);
          const deps: string[] = [];
          if (el.beginId && proj.elements.get(el.beginId)?.kind === 'pair') deps.push(el.beginId);
          if (el.endId && proj.elements.get(el.endId)?.kind === 'pair') deps.push(el.endId);
          pairDeps.set(el.id, deps);
        }
        const sorted = topoSort(pairIds, (id) => pairDeps.get(id) ?? []);
        assert.equal(sorted.cyclic.length, 0);

        for (const pid of sorted.ordered) {
          const el = proj.elements.get(pid)!;
          const srcIdx = el.beginId !== undefined ? idxById.get(el.beginId) : undefined;
          const trgIdx = el.endId !== undefined ? idxById.get(el.endId) : undefined;
          if (srcIdx === undefined || trgIdx === undefined) continue;
          idxById.set(el.id, items.length);
          items.push({
            el: 'edge',
            type: el.scType,
            src: { type: 'ref', value: srcIdx },
            trg: { type: 'ref', value: trgIdx },
          });
        }

        const addrs = await client.createElements(items);
        try {
          const liveTypes = await client.checkElements(addrs);
          for (let i = 0; i < items.length; i++) {
            assert.equal(liveTypes[i]!.value, items[i]!.type, `${file.relPath}[${i}] ScType mismatch`);
          }

          if (expectedLinks.length > 0) {
            const liveContents = await client.getLinkContents(expectedLinks.map((l) => addrs[l.idx]!));
            for (let i = 0; i < expectedLinks.length; i++) {
              const exp = expectedLinks[i]!;
              const got = liveContents[i]!;
              if (exp.kind === 'float') {
                assert.equal(got.type, 'float');
                assert.ok(Math.abs(Number(got.value) - Number(exp.content)) < 1e-4);
              } else {
                assert.equal(String(got.value), String(exp.content), `${file.relPath} link[${i}] mismatch`);
              }
            }
          }

          totalElements += addrs.length;
          totalLinks += expectedLinks.length;
        } finally {
          await client.deleteElements(addrs);
        }
      }

      // After C8 deduplicates 123 repeated `systemIdtf` nodes across multi-contour samples, ~1383 unique elements round-trip.
      assert.ok(totalElements >= 1_300, `Expected >= 1300 live elements round-tripped, got ${totalElements}`);
      assert.ok(totalLinks >= 80, `Expected >= 80 live links round-tripped, got ${totalLinks}`);
    } finally {
      await transport.disconnect();
    }
  },
);

test(
  'Live smoke: WHATWG WebSocket handshake close(4002) leaves 0 leaked sockets, plus 5k batch, 1.5MB link, and template params',
  { skip: SKIP_REASON },
  async () => {
    // 1. Silent HTTP 101 WebSocket server -> handshake times out -> real WHATWG WebSocket sends RFC 6455 Close(4002) frame (no InvalidAccessError!)
    const silentSockets = new Set<Socket>();
    let receivedCloseCode: number | null = null;
    const silentServer = createHttpServer();
    silentServer.on('upgrade', (req, sock) => {
      const tcp = sock as Socket;
      silentSockets.add(tcp);
      tcp.on('close', () => silentSockets.delete(tcp));
      tcp.on('data', (chunk: Buffer) => {
        // Parse masked client-to-server WebSocket frames looking for Close frame (opcode 0x8)
        let offset = 0;
        while (offset + 2 <= chunk.length) {
          const opcode = chunk[offset]! & 0x0f;
          const masked = (chunk[offset + 1]! & 0x80) !== 0;
          let payloadLen = chunk[offset + 1]! & 0x7f;
          offset += 2;
          if (payloadLen === 126 && offset + 2 <= chunk.length) {
            payloadLen = chunk.readUInt16BE(offset);
            offset += 2;
          } else if (payloadLen === 127) {
            break;
          }
          const maskStart = offset;
          if (masked) offset += 4;
          if (offset + payloadLen > chunk.length) break;
          if (opcode === 0x8 && payloadLen >= 2) {
            const b0 = masked ? chunk[offset]! ^ chunk[maskStart]! : chunk[offset]!;
            const b1 = masked ? chunk[offset + 1]! ^ chunk[maskStart + 1]! : chunk[offset + 1]!;
            receivedCloseCode = (b0 << 8) | b1;
            // Echo unmasked server Close frame and end TCP socket to complete RFC 6455 closing handshake
            tcp.end(Buffer.from([0x88, 0x02, b0, b1]));
            return;
          }
          offset += payloadLen;
        }
      });
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      tcp.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => silentServer.listen(0, '127.0.0.1', resolve));
    const { port: silentPort } = silentServer.address() as AddressInfo;

    try {
      const protocolErrors: ScServerError[] = [];
      const silentTransport = new WsTransport({
        webSocketFactory: createNodeWebSocket,
        handshakeTimeoutMs: 60,
        handshakeMaxAttempts: 1,
        onProtocolError: (e) => protocolErrors.push(e),
      });
      await assert.rejects(
        () => silentTransport.connect(`ws://127.0.0.1:${silentPort}`),
        (err: unknown) => err instanceof ScServerError && err.code === 'HANDSHAKE_FAILED',
      );
      assert.equal(
        protocolErrors.length,
        0,
        'Handshake close must use legal WHATWG close code (no InvalidAccessError)',
      );

      const deadline = Date.now() + 1_000;
      while ((receivedCloseCode === null || silentSockets.size > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(receivedCloseCode, 4002, 'Expected real WHATWG WebSocket to transmit RFC 6455 Close(4002) frame');
      assert.equal(silentSockets.size, 0, 'Expected TCP socket to close cleanly after RFC 6455 closing handshake');
    } finally {
      for (const s of silentSockets) s.destroy();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    }

    // 2. Live sc-server stress: 5,000-element batch, 1.5MB link, coexisting 5/5.0/"5", non-link settled error, and template params
    const transport = createLiveTransport();
    await transport.connect(LIVE_WS_URL);
    const client = new ScProtocolClient(transport);
    const toDelete: number[] = [];

    try {
      // 5,000-element batch round-trip
      const batch5k: ScConstructionItem[] = [];
      for (let i = 0; i < 2_500; i++) batch5k.push({ el: 'node', type: ScType.ConstNode });
      for (let i = 0; i < 2_500; i++) {
        batch5k.push({
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'ref', value: i },
          trg: { type: 'ref', value: (i + 1) % 2_500 },
        });
      }
      const addrs5k = await client.createElements(batch5k);
      try {
        assert.equal(addrs5k.length, 5_000);
        const types5k = await client.checkElements(addrs5k);
        assert.equal(types5k.length, 5_000);
        assert.equal(types5k[0]!.value, ScType.ConstNode.value);
        assert.equal(types5k[4_999]!.value, ScType.ConstPermPosArc.value);
      } finally {
        await client.deleteElements(addrs5k);
      }

      // 1.5MB link round-trip + coexisting int 5 / float 5.0 / string "5" + non-link settled error
      const bigContent = 'A'.repeat(1_500_000);
      const [bigLink, int5, flt5, str5, plainNode] = await client.createElements([
        { el: 'link', type: ScType.ConstNodeLink, content: bigContent, contentType: 'string' },
        { el: 'link', type: ScType.ConstNodeLink, content: 5, contentType: 'int' },
        { el: 'link', type: ScType.ConstNodeLink, content: 5, contentType: 'float' },
        { el: 'link', type: ScType.ConstNodeLink, content: '5', contentType: 'string' },
        { el: 'node', type: ScType.ConstNode },
      ]);
      toDelete.push(bigLink!, int5!, flt5!, str5!, plainNode!);

      const [gotBig] = await client.getLinkContents([bigLink!]);
      assert.equal(gotBig!.type, 'string');
      assert.equal(gotBig!.value, bigContent);

      const found5 = await client.searchLinksByContents([5, '5']);
      assert.ok(found5[0]!.includes(int5!) && found5[0]!.includes(flt5!));
      assert.ok(found5[1]!.includes(str5!));

      const settledNonLink = await client.getLinkContentsSettled([int5!, plainNode!]);
      assert.deepEqual(settledNonLink[0], { ok: true, value: { type: 'int', value: 5 } });
      assert.equal(settledNonLink[1]!.ok, false);

      // Live template by idtf & addr with params (addr and idtf substitution)
      const stamp = Date.now();
      const tplIdtf = `ostis_live_tpl_${stamp}`;
      const targetIdtf = `ostis_live_target_${stamp}`;
      const [targetAddr] = await client.queryKeynodes([
        { command: 'resolve', idtf: targetIdtf, elType: ScType.ConstNodeClass },
      ]);
      toDelete.push(targetAddr!);
      await client.createElementsByScs([`${tplIdtf} = [* _src _-> _trg;; *];;`]);
      const [tplAddr] = await client.queryKeynodes([{ command: 'find', idtf: tplIdtf }]);
      assert.ok(tplAddr! > 0);
      toDelete.push(tplAddr!);

      const generated = await client.generateByTemplate({ kind: 'idtf', idtf: tplIdtf }, { _src: targetAddr! });
      assert.ok(generated !== null && generated.addrs.length === 3);
      toDelete.push(...generated.addrs.filter((a) => a !== targetAddr));

      const searched = await client.searchByTemplate({ kind: 'addr', addr: tplAddr! }, { _src: targetIdtf });
      assert.ok(searched.length >= 1);
      assert.ok(searched.some((m) => m.addrs[m.aliases['_src']!] === targetAddr));
    } finally {
      if (toDelete.length > 0) await client.deleteElements(toDelete);
      await transport.disconnect();
    }
  },
);

test(
  'Live smoke (Phase 2.2): starter KB pull/search/neighborhood + full GraphPusher <-> GraphPuller round-trip, delta, recreate, and Ctrl+Z tombstone',
  { skip: SKIP_REASON },
  async () => {
    const transport = createLiveTransport();
    await transport.connect(LIVE_WS_URL);
    const client = new ScProtocolClient(transport);
    const keynodes = new KeynodeCache(client);
    const pushLedger = new AuxAddrLedger();
    const puller = new GraphPuller(client, keynodes);
    const pusher = new GraphPusher(client, keynodes, pushLedger);

    const stamp = Date.now();
    const wsIdtf = `ostis_live_p22_ws_${stamp}`;
    const createdAddrsToCleanup = new Set<number>();

    try {
      // 1. Pull starter KB `ostis_studio_workspace` + search Cyrillic & ASCII + bounded hub neighborhood
      const starter = await puller.pullStructure('ostis_studio_workspace');
      const starterIdtfs = new Set([...starter.projection.elements.values()].map((e) => e.systemIdtf));
      assert.equal(starterIdtfs.has('concept_ostis_system'), true);
      assert.equal(starterIdtfs.has('concept_knowledge_base'), true);
      assert.equal(starterIdtfs.has('concept_sc_agent'), true);
      const pulledSys = [...starter.projection.elements.values()].find((e) => e.systemIdtf === 'concept_ostis_system')!;
      assert.equal(pulledSys.mainIdtfs['lang_ru'], 'OSTIS-система');
      assert.equal(pulledSys.mainIdtfs['lang_en'], 'OSTIS system');

      // M1: case-variant batching matches lowercase Cyrillic `'база'` -> `'База знаний'`
      // and `'ostis'` -> `'concept_ostis_system'` (`system_idtf`) + `'OSTIS-система'` (`main_idtf`) => `'both'`!
      const cyrHits = await puller.searchByText('база');
      assert.ok(cyrHits.some((h) => h.systemIdtf === 'concept_knowledge_base'));
      const ostisHits = await puller.searchByText('ostis');
      const ostisHit = ostisHits.find((h) => h.systemIdtf === 'concept_ostis_system');
      assert.ok(ostisHit !== undefined);
      assert.equal(ostisHit.matchSource, 'both');

      // M3: `pullNeighborhood` with small `maxEdges` must exclude service arcs and still return real domain pairs!
      const sysNb = await puller.pullNeighborhood('concept_ostis_system', { maxEdges: 2 });
      const sysNbPairs = [...sysNb.projection.elements.values()].filter((e) => e.kind === 'pair');
      assert.ok(sysNbPairs.length > 0, 'M3: pullNeighborhood must return domain pairs even with small maxEdges');

      const hubPull = await puller.pullNeighborhood('lang_ru', { maxEdges: 5 });
      assert.ok(hubPull.projection.elements.size >= 1);
      if ((hubPull.totalEdgeCount ?? 0) > 5) {
        assert.equal(hubPull.truncated, true);
      }

      // 2. Full live round-trip in isolated workspace `wsIdtf`
      const doc = createDocument();
      const nMain = createNode(doc, {
        scType: ScType.ConstNodeClass.value,
        systemIdtf: `live_node_main_${stamp}`,
        mainIdtfs: { lang_ru: `Живой узел ${stamp}`, lang_en: `Live node ${stamp}` },
      });
      const nSub = createNode(doc, {
        scType: ScType.ConstNodeClass.value,
        systemIdtf: `live_node_sub_${stamp}`,
        mainIdtfs: { lang_ru: 'Подузел' },
      });
      const nLang = createNode(doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
      const nNrel = createNode(doc, { scType: ScType.ConstNodeNonRole.value, systemIdtf: 'nrel_inclusion' });
      const bus = createBus(doc, {
        ownerId: nMain.id,
        points: [
          { x: 0, y: 0 },
          { x: 0, y: 80 },
        ],
      });
      const lInt = createNode(doc, {
        scType: ScType.ConstNodeLink.value,
        content: { kind: 'int', mimeType: 'content/term', fileName: '', visible: true, data: '777' },
      });
      const lReal = createNode(doc, {
        scType: ScType.ConstNodeLink.value,
        content: { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '5' },
      });
      const lPng = createNode(doc, {
        scType: ScType.ConstNodeLink.value,
        content: { kind: 'data', mimeType: 'image/png', fileName: 'x.png', visible: true, data: 'AQIDBA==' },
      });
      const lUrl = createNode(doc, {
        scType: ScType.ConstNodeLink.value,
        content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
      });

      const pTemp = createPair(doc, { scType: ScType.ConstActualTempPosArc.value, beginId: bus.id, endId: nSub.id });
      const pFuz = createPair(doc, { scType: ScType.ConstFuzArc.value, beginId: nSub.id, endId: lInt.id });
      const pCommon = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: nMain.id, endId: nSub.id });
      const pAttr = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: nNrel.id, endId: pCommon.id });

      const c1 = createContour(doc, {
        systemIdtf: `live_contour_${stamp}`,
        mainIdtfs: { lang_ru: 'Живой контур' },
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
          { x: 100, y: 80 },
          { x: 0, y: 80 },
        ],
      });
      const nLangClone = createNode(doc, {
        scType: ScType.ConstNodeClass.value,
        systemIdtf: 'lang_ru',
        parentId: c1.id,
        visualAliasOfId: nLang.id,
      });
      const nVar = createNode(doc, {
        scType: ScType.VarNode.value,
        systemIdtf: `_live_var_${stamp}`,
        parentId: c1.id,
      });
      const pVar = createPair(doc, {
        scType: ScType.VarPermPosArc.value,
        beginId: nLangClone.id,
        endId: nVar.id,
        parentId: c1.id,
      });

      const proj0 = projectDocumentSemantics(doc);
      const rep0 = await pusher.pushProjection(proj0, {
        workspaceIdtf: wsIdtf,
        mutationHook: {
          onCreatedAddrs: (addrs) => {
            for (const a of addrs) createdAddrsToCleanup.add(a);
          },
        },
      });
      assert.equal(rep0.warnings.length, 0);
      assert.equal(rep0.assignedAddrs.size, proj0.elements.size);

      // Verify freshly created node with `nrel_system_identifier` is discoverable via `keynodes: find` on live sc-server!
      keynodes.invalidate(`live_node_main_${stamp}`);
      const foundMainAddr = await keynodes.findKeynode(`live_node_main_${stamp}`);
      assert.equal(foundMainAddr, rep0.assignedAddrs.get(nMain.id));

      // Pull back from live sc-server into clean DocumentSessionStore!
      const pullLedger = new AuxAddrLedger();
      const pulled = await puller.pullStructure(wsIdtf, { ledger: pullLedger });
      assert.equal(pulled.warnings.length, 0);
      const cleanStore = new DocumentSessionStore(createDocument());
      const applied = cleanStore.applyExternalDelta(pulled.delta, { recordInHistory: false });
      assert.equal(applied.warnings.length, 0);

      const rtProj = projectDocumentSemantics(cleanStore.getDocument());
      assert.equal(rtProj.elements.size, proj0.elements.size);
      const rtByAddr = new Map([...rtProj.elements.values()].map((e) => [e.scAddr!, e]));
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(pTemp.id)!)?.scType, ScType.ConstActualTempPosArc.value);
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(pFuz.id)!)?.scType, ScType.ConstFuzArc.value);
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(pAttr.id)!)?.scType, ScType.ConstPermPosArc.value);
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(nVar.id)!)?.scType, ScType.VarNode.value);
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(pVar.id)!)?.scType, ScType.VarPermPosArc.value);
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(lInt.id)!)?.content?.data, '777');
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(lReal.id)!)?.content?.data, '5');
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(lPng.id)!)?.content?.mimeType, 'image/png');
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(lUrl.id)!)?.content?.kind, 'url');
      assert.equal(rtByAddr.get(rep0.assignedAddrs.get(nMain.id)!)?.mainIdtfs['lang_ru'], `Живой узел ${stamp}`);

      // C13: verify `memberContourIds` survived `applyExternalDelta` AND re-push preserves `c1 -> lang_ru` on live server!
      const rtLang = rtByAddr.get(rep0.assignedAddrs.get(nLang.id)!)!;
      const rtC1 = rtByAddr.get(rep0.assignedAddrs.get(c1.id)!)!;
      assert.deepEqual(rtLang.memberContourIds, [rtC1.id]);
      const c1LangArcBeforeRepush = pullLedger.getContourMembershipArc(rtC1.id, rtLang.id)!.arcAddr;
      await new GraphPusher(client, keynodes, pullLedger).pushProjection(rtProj, {
        workspaceIdtf: wsIdtf,
        mutationHook: {
          onCreatedAddrs: (addrs) => {
            for (const a of addrs) createdAddrsToCleanup.add(a);
          },
        },
      });
      const [c1ArcAfterRepush] = await client.checkElements([c1LangArcBeforeRepush]);
      assert.ok(c1ArcAfterRepush!.value > 0, 'C13: c1 -> lang_ru arc must survive Pull->Apply->Push on live server');

      // 3. Live incremental delta: in-place mainIdtf edit, type erase+recreate, delete + Ctrl+Z resurrection
      for (const [id, addr] of rep0.assignedAddrs) {
        const el = doc.elements.get(id);
        if (el !== undefined) el.scAddr = addr;
      }
      const synced0 = projectDocumentSemantics(doc);
      const ruLinkBefore = pushLedger.getMainIdtfRecord(nMain.id, 'lang_ru')!.linkAddr;

      nMain.mainIdtfs = { lang_ru: `Обновлённый узел ${stamp}`, lang_en: `Live node ${stamp}` };
      nSub.scType = ScType.ConstNodeRole.value; // forces live erase + recreate + reattach of `pTemp`, `pFuz`, `pCommon`, `pAttr`!
      const proj1 = projectDocumentSemantics(doc);
      const delta1 = computeSemanticDelta(synced0, proj1, { ignoreScAddr: true });
      const rep1 = await pusher.pushDelta(delta1, proj1, {
        workspaceIdtf: wsIdtf,
        previousProjection: synced0,
        mutationHook: {
          onCreatedAddrs: (addrs) => {
            for (const a of addrs) createdAddrsToCleanup.add(a);
          },
        },
      });
      assert.equal(pushLedger.getMainIdtfRecord(nMain.id, 'lang_ru')!.linkAddr, ruLinkBefore);
      const newSubAddr = rep1.assignedAddrs.get(nSub.id)!;
      assert.ok(newSubAddr > 0);
      assert.equal(pushLedger.isErased(newSubAddr), false, 'C1: recreated nSub addr must not stay in erasedAddrs');

      // C1: follow-up edit on recreated `nSub` must update in-place without duplicating `nrel_main_idtf`!
      for (const [id, addr] of rep1.assignedAddrs) {
        const el = doc.elements.get(id);
        if (el !== undefined) el.scAddr = addr;
      }
      const synced1 = projectDocumentSemantics(doc);
      nSub.mainIdtfs = { lang_ru: `Подузел обновлён ${stamp}` };
      const projSubEdit = projectDocumentSemantics(doc);
      await pusher.pushDelta(computeSemanticDelta(synced1, projSubEdit, { ignoreScAddr: true }), projSubEdit, {
        workspaceIdtf: wsIdtf,
        previousProjection: synced1,
        mutationHook: {
          onCreatedAddrs: (addrs) => {
            for (const a of addrs) createdAddrsToCleanup.add(a);
          },
        },
      });
      const pulledAfterSubEdit = await puller.pullStructure(wsIdtf);
      const pulledSub = [...pulledAfterSubEdit.projection.elements.values()].find((e) => e.scAddr === newSubAddr)!;
      assert.equal(pulledSub.mainIdtfs['lang_ru'], `Подузел обновлён ${stamp}`);

      // Delete `lUrl` then resurrect with dead `scAddr` (Ctrl+Z tombstone on live server!)
      const synced1b = projectDocumentSemantics(doc);
      const deadUrlAddr = lUrl.scAddr!;
      doc.elements.delete(lUrl.id);
      const projDel = projectDocumentSemantics(doc);
      await pusher.pushDelta(computeSemanticDelta(synced1b, projDel, { ignoreScAddr: true }), projDel, {
        workspaceIdtf: wsIdtf,
        previousProjection: synced1b,
      });
      assert.equal(pushLedger.isErased(deadUrlAddr), true);

      doc.elements.set(lUrl.id, { ...lUrl, scAddr: deadUrlAddr });
      const projUndo = projectDocumentSemantics(doc);
      const repUndo = await pusher.pushDelta(
        computeSemanticDelta(projDel, projUndo, { ignoreScAddr: true }),
        projUndo,
        {
          workspaceIdtf: wsIdtf,
          previousProjection: projDel,
          mutationHook: {
            onCreatedAddrs: (addrs) => {
              for (const a of addrs) createdAddrsToCleanup.add(a);
            },
          },
        },
      );
      const freshUrlAddr = repUndo.assignedAddrs.get(lUrl.id)!;
      assert.ok(freshUrlAddr > 0);
      assert.equal(pushLedger.isErased(freshUrlAddr), false, 'C1: recycled resurrected addr must be unmarked');
      // Verify follow-up edit on resurrected `lUrl` succeeds cleanly on live server!
      doc.elements.get(lUrl.id)!.scAddr = freshUrlAddr;
      const syncedUndo = projectDocumentSemantics(doc);
      (doc.elements.get(lUrl.id) as typeof lUrl).content = {
        kind: 'url',
        mimeType: 'text/uri-list',
        fileName: '',
        visible: true,
        data: `https://ostis.net/${stamp}`,
      };
      const projUndoEdit = projectDocumentSemantics(doc);
      await pusher.pushDelta(computeSemanticDelta(syncedUndo, projUndoEdit, { ignoreScAddr: true }), projUndoEdit, {
        workspaceIdtf: wsIdtf,
        previousProjection: syncedUndo,
      });
      const [updatedUrlVal] = await client.getLinkContents([freshUrlAddr]);
      assert.equal(updatedUrlVal?.value, `https://ostis.net/${stamp}`);
      assert.equal(nLang.parentId, NO_PARENT);
    } finally {
      const wsAddr = await keynodes.findKeynode(wsIdtf);
      if (wsAddr !== null && wsAddr > 0) createdAddrsToCleanup.add(wsAddr);
      if (createdAddrsToCleanup.size > 0) {
        await client.deleteElements([...createdAddrsToCleanup]);
      }
      await transport.disconnect();
    }
  },
);

test(
  'Live smoke (Audit regressions C4–C12, M5, M8, M13, O1): real sc-server@0.10.2 verification',
  { skip: SKIP_REASON },
  async () => {
    const protoErrors: ScServerError[] = [];
    const transport = createLiveTransport({
      onProtocolError: (e) => protoErrors.push(e),
      handshakeIdtf: 'привет_невалидный',
    });

    // C12 + M8: parallel connect(sameUrl) coalesces cleanly even with invalid handshakeIdtf fallback!
    await Promise.all([transport.connect(LIVE_WS_URL), transport.connect(LIVE_WS_URL)]);
    assert.equal(transport.status, 'connected');

    const client = new ScProtocolClient(transport);
    const cache = new KeynodeCache(client);
    const toDelete: number[] = [];

    try {
      const [nodeA, link1, link2, tempToDelete] = await client.createElements([
        { el: 'node', type: ScType.ConstNode },
        { el: 'link', type: ScType.ConstNodeLink, content: 'init1', contentType: 'string' },
        { el: 'link', type: ScType.ConstNodeLink, content: 'init2', contentType: 'string' },
        { el: 'node', type: ScType.ConstNode },
      ]);
      toDelete.push(nodeA!, link1!, link2!);
      await client.deleteElements([tempToDelete!]);

      // C4: uint32 wrap attack MUST be rejected client-side and leave nodeA intact!
      await assert.rejects(
        () => client.deleteElements([2 ** 32 + nodeA!]),
        (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
      );

      // C8 + C10: checkElements([nodeA, deleted, link1]) with >2^31-1 timeout succeeds via bisection without 1ms overflow!
      const checked = await client.checkElements([nodeA!, tempToDelete!, link1!], { timeoutMs: 3_000_000_000 });
      assert.deepEqual(
        checked.map((t) => t.value),
        [ScType.ConstNode.value, ScType.Unknown.value, ScType.ConstNodeLink.value],
      );

      // C7: getLinkContentsSettled & setLinkContentsSettled recover valid links around plain node & deleted addr
      const getRes = await client.getLinkContentsSettled([link1!, nodeA!, link2!, tempToDelete!]);
      assert.deepEqual(getRes[0], { ok: true, value: { type: 'string', value: 'init1' } });
      assert.equal(getRes[1]!.ok, false);
      assert.deepEqual(getRes[2], { ok: true, value: { type: 'string', value: 'init2' } });
      assert.equal(getRes[3]!.ok, false);

      const setRes = await client.setLinkContentsSettled([
        { addr: link1!, type: 'string', data: 'MUTATED_1' },
        { addr: nodeA!, type: 'string', data: 'bad' },
        { addr: link2!, type: 'string', data: 'MUTATED_2' },
      ]);
      assert.deepEqual(setRes[0], { ok: true, value: true });
      assert.equal(setRes[1]!.ok, false);
      assert.deepEqual(setRes[2], { ok: true, value: true });
      const verifyLinks = await client.getLinkContents([link1!, link2!]);
      assert.deepEqual(verifyLinks, [
        { type: 'string', value: 'MUTATED_1' },
        { type: 'string', value: 'MUTATED_2' },
      ]);

      // C6: createEvents([valid, deleted]) rolls back valid subscription with ZERO live event leaks!
      const leakedEvents: ScWireEventFrame[] = [];
      const unsub = client.subscribeEvent((e) => leakedEvents.push(e));
      try {
        await assert.rejects(
          () =>
            client.createEvents([
              { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: nodeA! },
              { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: tempToDelete! },
            ]),
          (e: unknown) => e instanceof ScServerError && e.code === 'RPC_ERROR',
        );
        // Trigger outgoing arc on nodeA — if subscription #0 leaked, an event would arrive!
        const [probeArc] = await client.createElements([
          {
            el: 'edge',
            type: ScType.ConstPermPosArc,
            src: { type: 'addr', value: nodeA! },
            trg: { type: 'addr', value: link1! },
          },
        ]);
        toDelete.push(probeArc!);
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(leakedEvents.length, 0, 'Rolled-back createEvents must NOT leak live server subscriptions');

        // Note: `probeArc` may reuse `tempToDelete`'s freed slot in sc-machine's allocator, so use an unallocated addr!
        const settledEv = await client.createEventsSettled([
          { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: nodeA! },
          { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 999_999_999 },
        ]);
        const createdSettledIds = settledEv.filter((o) => o.ok).map((o) => o.value);
        try {
          assert.equal(settledEv[0]!.ok, true);
          assert.equal(settledEv[1]!.ok, false);
        } finally {
          if (createdSettledIds.length > 0) {
            await client.destroyEvents(createdSettledIds);
          }
        }
      } finally {
        unsub();
      }

      // C9: nonce-link session marker detects RAM loss AND slot reuse even when built-in keynode addrs are unchanged!
      await cache.findKeynodes(['nrel_main_idtf', 'nrel_system_identifier', 'action']);
      const markerAddr = await cache.establishSessionMarker();
      assert.equal(await cache.verifyServerIdentity(), true);
      // Overwriting marker link content simulates another client reusing the same deterministic slot after restart!
      await client.setLinkContents([{ addr: markerAddr, type: 'string', data: 'different-session-nonce' }]);
      assert.equal(await cache.verifyServerIdentity(), false);
      assert.equal(cache.size, 0);
      await client.deleteElements([markerAddr]);

      // C5: valid scientific float32 (1e30) round-trips AND succeeds in searchLinksByContents!
      const [sciFloatLink] = await client.createElements([
        { el: 'link', type: ScType.ConstNodeLink, content: 1e30, contentType: 'float' },
      ]);
      toDelete.push(sciFloatLink!);
      const sciFound = await client.searchLinksByContents([1e30]);
      assert.ok(sciFound[0]!.includes(sciFloatLink!));

      // M8 + O1: mixed valid/Cyrillic/whitespace findKeynodes + concurrent cold-cache coalescing
      const mixed = await cache.findKeynodes(['nrel_main_idtf', 'привет_мир', '   ']);
      assert.ok((mixed.get('nrel_main_idtf') ?? 0) > 0);
      assert.equal(mixed.get('привет_мир'), 0);
      assert.equal(mixed.get('   '), 0);

      cache.clear();
      const herd = await Promise.all(Array.from({ length: 50 }, () => cache.findKeynode('nrel_main_idtf')));
      assert.ok(herd[0]! > 0 && herd.every((a) => a === herd[0]));

      // C5, C11, M13 quick client-side guards
      await assert.rejects(() => client.searchLinksByContents([2_147_483_648]), ScServerError);
      await assert.rejects(() => client.searchLinksByContentSubstrings(['']), ScServerError);
      await assert.rejects(
        () =>
          client.generateByTemplate({
            kind: 'triples',
            triples: [
              [
                { type: 'addr', value: nodeA! },
                { type: 'type', value: ScType.VarPermPosArc },
                { type: 'type', value: ScType.Unknown },
              ],
            ],
          }),
        ScServerError,
      );
    } finally {
      if (toDelete.length > 0) await client.deleteElements(toDelete);
      // M5: >123B UTF-8 close reason on real Node 22 WHATWG WebSocket produces 0 protocol errors!
      await transport.disconnect(1000, 'Ж'.repeat(70));
      assert.equal(protoErrors.length, 0);
    }
  },
);

test(
  'Live smoke (Phase 2.2 Audit regressions C1–C13, M1–M7, M14, M15, M17): real sc-server@0.10.2 verification',
  { skip: SKIP_REASON },
  async () => {
    const transport = createLiveTransport();
    await transport.connect(LIVE_WS_URL);
    const client = new ScProtocolClient(transport);
    const keynodes = new KeynodeCache(client);
    const puller = new GraphPuller(client, keynodes);
    const stamp = Date.now();
    const wsBase = `ostis_live_p22_audit_${stamp}`;
    const toCleanup = new Set<number>();
    const hookTrack = {
      onCreatedAddrs: (addrs: readonly number[]) => {
        for (const a of addrs) toCleanup.add(a);
      },
    };

    try {
      const langRuAddr = (await keynodes.findKeynode('lang_ru'))!;
      const langEnAddr = (await keynodes.findKeynode('lang_en'))!;
      const nrelMainAddr = (await keynodes.findKeynode('nrel_main_idtf'))!;

      // C2: deleting reused KB keynode & pulled `lang_ru` must NEVER destroy KB nodes or external arcs!
      const [kbNode, extPeer, extArc] = await client.createElements([
        { el: 'node', type: ScType.ConstNodeClass },
        { el: 'node', type: ScType.ConstNode },
        { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 0 }, trg: { type: 'ref', value: 1 } },
      ]);
      const nrelSysAddr = (await keynodes.findKeynode('nrel_system_identifier'))!;
      const kbIdtf = `live_kb_c2_${stamp}`;
      const [kbSysLink, kbSysCommon, kbSysNrel] = await client.createElements([
        { el: 'link', type: ScType.ConstNodeLink, content: kbIdtf, contentType: 'string' },
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: kbNode! },
          trg: { type: 'ref', value: 0 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelSysAddr },
          trg: { type: 'ref', value: 1 },
        },
      ]);
      for (const a of [kbNode!, extPeer!, extArc!, kbSysLink!, kbSysCommon!, kbSysNrel!]) toCleanup.add(a);

      const c2Ledger = new AuxAddrLedger();
      const c2Pusher = new GraphPusher(client, keynodes, c2Ledger);
      const c2Doc = createDocument();
      const nKb = createNode(c2Doc, { scType: ScType.ConstNodeClass.value, systemIdtf: kbIdtf });
      const nRu = createNode(c2Doc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'lang_ru' });
      const c2Rep0 = await c2Pusher.pushProjection(projectDocumentSemantics(c2Doc), {
        workspaceIdtf: `${wsBase}_c2`,
        mutationHook: hookTrack,
      });
      for (const [id, addr] of c2Rep0.assignedAddrs) c2Doc.elements.get(id)!.scAddr = addr;
      const c2Synced0 = projectDocumentSemantics(c2Doc);

      // Change type on reused KB node -> warns only, never destroys `kbNode` or `extArc`!
      nKb.scType = ScType.ConstNodeTuple.value;
      const c2ProjType = projectDocumentSemantics(c2Doc);
      const c2RepType = await c2Pusher.pushDelta(
        computeSemanticDelta(c2Synced0, c2ProjType, { ignoreScAddr: true }),
        c2ProjType,
        { previousProjection: c2Synced0, workspaceIdtf: `${wsBase}_c2`, mutationHook: hookTrack },
      );
      assert.ok(c2RepType.warnings.length > 0);
      const [kbAfterType, extArcAfterType] = await client.checkElements([kbNode!, extArc!]);
      assert.equal(kbAfterType!.value, ScType.ConstNodeClass.value);
      assert.ok(extArcAfterType!.value > 0);

      // Delete both from canvas -> KB nodes & external arc remain alive!
      const c2Synced1 = projectDocumentSemantics(c2Doc);
      c2Doc.elements.delete(nKb.id);
      c2Doc.elements.delete(nRu.id);
      const c2ProjDel = projectDocumentSemantics(c2Doc);
      await c2Pusher.pushDelta(computeSemanticDelta(c2Synced1, c2ProjDel, { ignoreScAddr: true }), c2ProjDel, {
        previousProjection: c2Synced1,
        workspaceIdtf: `${wsBase}_c2`,
      });
      const [kbAfterDel, extAfterDel, ruAfterDel] = await client.checkElements([kbNode!, extArc!, langRuAddr]);
      assert.equal(kbAfterDel!.value, ScType.ConstNodeClass.value);
      assert.ok(extAfterDel!.value > 0);
      assert.equal(ruAfterDel!.value, ScType.ConstNodeClass.value);

      // C2: Delete -> Ctrl+Z resurrect -> 2nd Delete of reused KB keynode MUST still keep `kbNode` & `extArc` alive!
      c2Doc.elements.set(nKb.id, { ...nKb, scAddr: kbNode! });
      const c2ProjUndo = projectDocumentSemantics(c2Doc);
      await c2Pusher.pushDelta(computeSemanticDelta(c2ProjDel, c2ProjUndo, { ignoreScAddr: true }), c2ProjUndo, {
        previousProjection: c2ProjDel,
        workspaceIdtf: `${wsBase}_c2`,
        mutationHook: hookTrack,
      });
      c2Doc.elements.delete(nKb.id);
      const c2ProjDel2 = projectDocumentSemantics(c2Doc);
      await c2Pusher.pushDelta(computeSemanticDelta(c2ProjUndo, c2ProjDel2, { ignoreScAddr: true }), c2ProjDel2, {
        previousProjection: c2ProjUndo,
        workspaceIdtf: `${wsBase}_c2`,
      });
      const [kbAfterDel2, extAfterDel2] = await client.checkElements([kbNode!, extArc!]);
      assert.equal(kbAfterDel2!.value, ScType.ConstNodeClass.value);
      assert.ok(extAfterDel2!.value > 0);

      // C3 + C4 + C6 + C10 + C12 + M6 + M17 on live server
      const miscLedger = new AuxAddrLedger();
      const miscPusher = new GraphPusher(client, keynodes, miscLedger);
      const miscDoc = createDocument();
      createNode(miscDoc, {
        scType: ScType.ConstNodeLink.value,
        content: { kind: 'real', mimeType: 'content/term', fileName: '', visible: true, data: '1e-50' },
      });
      const nBadIdtf = createNode(miscDoc, {
        scType: ScType.ConstNode.value,
        systemIdtf: '__',
        mainIdtfs: { __: 'bad', lang_ru: `Живой C6 ${stamp}` },
      });
      const m6a = createNode(miscDoc, { scType: ScType.ConstNode.value });
      const m6b = createNode(miscDoc, { scType: ScType.ConstNode.value });
      const m6Edge = createPair(miscDoc, { scType: ScType.ConstCommonEdge.value, beginId: m6a.id, endId: m6b.id });

      const miscProj0 = projectDocumentSemantics(miscDoc);
      // C12: concurrent double push rejects 2nd call cleanly with zero duplicates
      const [firstRes, secondRes] = await Promise.allSettled([
        miscPusher.pushProjection(miscProj0, { workspaceIdtf: `${wsBase}_misc`, mutationHook: hookTrack }),
        miscPusher.pushProjection(miscProj0, { workspaceIdtf: `${wsBase}_misc`, mutationHook: hookTrack }),
      ]);
      assert.equal(firstRes.status, 'fulfilled');
      assert.equal(secondRes.status, 'rejected');
      const miscRep0 = (firstRes as PromiseFulfilledResult<Awaited<ReturnType<GraphPusher['pushProjection']>>>).value;
      for (const [id, addr] of miscRep0.assignedAddrs) miscDoc.elements.get(id)!.scAddr = addr;
      const miscSynced0 = projectDocumentSemantics(miscDoc);

      // M6: swap CommonEdge endpoints `(A, B) -> (B, A)` -> must NOT recreate!
      const origEdgeAddr = m6Edge.scAddr!;
      m6Edge.beginId = m6b.id;
      m6Edge.endId = m6a.id;
      const swappedProj = projectDocumentSemantics(miscDoc);
      const swapRep = await miscPusher.pushProjection(swappedProj, {
        workspaceIdtf: `${wsBase}_misc`,
        mutationHook: hookTrack,
      });
      assert.equal(swapRep.assignedAddrs.has(m6Edge.id), false);
      assert.ok((await client.checkElements([origEdgeAddr]))[0]!.value > 0);

      // C6: externally delete `mainIdtf` link on live server -> edit recreates 4-tuple cleanly!
      const deadMainLink = miscLedger.getMainIdtfRecord(nBadIdtf.id, 'lang_ru')!.linkAddr;
      await client.deleteElements([deadMainLink]);
      nBadIdtf.mainIdtfs = { __: 'bad', lang_ru: `Восстановлен C6 ${stamp}` };
      const c6Proj = projectDocumentSemantics(miscDoc);
      await miscPusher.pushDelta(computeSemanticDelta(miscSynced0, c6Proj, { ignoreScAddr: true }), c6Proj, {
        previousProjection: miscSynced0,
        workspaceIdtf: `${wsBase}_misc`,
        mutationHook: hookTrack,
      });
      const pulledMisc = await puller.pullStructure(`${wsBase}_misc`);
      const pulledBad = [...pulledMisc.projection.elements.values()].find((e) => e.scAddr === nBadIdtf.scAddr)!;
      assert.equal(pulledBad.mainIdtfs['lang_ru'], `Восстановлен C6 ${stamp}`);

      // C8: real multi-contour `infosec_kb.scs` pushes to live server with 0 duplicate systemIdtf warnings!
      const infoDoc = readScs(readFileSync('src/app/samples/infosec_kb.scs', 'utf8')).document;
      const infoProj = projectDocumentSemantics(infoDoc);
      const infoRep = await new GraphPusher(client, keynodes, new AuxAddrLedger()).pushProjection(infoProj, {
        workspaceIdtf: `${wsBase}_infosec`,
        mutationHook: hookTrack,
      });
      assert.equal(
        infoRep.warnings.filter((w) => w.includes('duplicate systemIdtf')).length,
        0,
        'C8: infosec_kb.scs must push to live sc-server with 0 duplicate systemIdtf warnings',
      );

      // M14: TWO nodes sharing ONE `nrel_main_idtf` link tagged with `lang_ru` + `lang_en` on live server -> edit only node1 `lang_ru`!
      const m14WsIdtf = `${wsBase}_m14`;
      const m14WsAddr = (await keynodes.resolveKeynodes([{ idtf: m14WsIdtf, elType: ScType.ConstNodeStructure }])).get(
        m14WsIdtf,
      )!;
      toCleanup.add(m14WsAddr);
      const m14Created = await client.createElements([
        { el: 'node', type: ScType.ConstNodeClass },
        { el: 'node', type: ScType.ConstNodeClass },
        { el: 'link', type: ScType.ConstNodeLink, content: `OSTIS_${stamp}`, contentType: 'string' },
        { el: 'edge', type: ScType.ConstCommonArc, src: { type: 'ref', value: 0 }, trg: { type: 'ref', value: 2 } },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelMainAddr },
          trg: { type: 'ref', value: 3 },
        },
        { el: 'edge', type: ScType.ConstCommonArc, src: { type: 'ref', value: 1 }, trg: { type: 'ref', value: 2 } },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelMainAddr },
          trg: { type: 'ref', value: 5 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: langRuAddr },
          trg: { type: 'ref', value: 2 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: langEnAddr },
          trg: { type: 'ref', value: 2 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: m14WsAddr },
          trg: { type: 'ref', value: 0 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: m14WsAddr },
          trg: { type: 'ref', value: 1 },
        },
      ]);
      for (const a of m14Created) toCleanup.add(a);
      const m14NodeAddr = m14Created[0]!;
      const m14PeerAddr = m14Created[1]!;

      const m14Ledger = new AuxAddrLedger();
      const pulledM14 = await puller.pullStructure(m14WsIdtf, { ledger: m14Ledger });
      const m14Store = new DocumentSessionStore(createDocument());
      m14Store.applyExternalDelta(pulledM14.delta, { recordInHistory: false });
      const m14Prev = projectDocumentSemantics(m14Store.getDocument());
      const m14Local = [...m14Store.getDocument().elements.values()].find((e) => e.scAddr === m14NodeAddr)!;
      m14Local.mainIdtfs = { lang_ru: `ОСТИС_${stamp}`, lang_en: `OSTIS_${stamp}` };
      const m14Next = projectDocumentSemantics(m14Store.getDocument());
      await new GraphPusher(client, keynodes, m14Ledger).pushDelta(
        computeSemanticDelta(m14Prev, m14Next, { ignoreScAddr: true }),
        m14Next,
        { previousProjection: m14Prev, workspaceIdtf: m14WsIdtf, mutationHook: hookTrack },
      );
      const repulledM14 = await puller.pullStructure(m14WsIdtf);
      const repulledM14Node = [...repulledM14.projection.elements.values()].find((e) => e.scAddr === m14NodeAddr)!;
      const repulledM14Peer = [...repulledM14.projection.elements.values()].find((e) => e.scAddr === m14PeerAddr)!;
      assert.deepEqual(repulledM14Node.mainIdtfs, { lang_ru: `ОСТИС_${stamp}`, lang_en: `OSTIS_${stamp}` });
      assert.deepEqual(repulledM14Peer.mainIdtfs, { lang_ru: `OSTIS_${stamp}`, lang_en: `OSTIS_${stamp}` });
    } finally {
      for (const suffix of ['_c2', '_misc', '_infosec', '_m14']) {
        const wsAddr = await keynodes.findKeynode(`${wsBase}${suffix}`);
        if (wsAddr !== null && wsAddr > 0) toCleanup.add(wsAddr);
      }
      if (toCleanup.size > 0) {
        await client.deleteElements([...toCleanup]);
      }
      await transport.disconnect();
    }
  },
);

test(
  'Live smoke (Phase 2.3 T4): 2-client contour sync, empty-contour move, BeforeChangeLinkContent, aux_link/workspace erase, and 0 leaked subs',
  { skip: SKIP_REASON },
  async () => {
    const stamp = Date.now();
    const wsIdtf = `ostis_live_p23_ws_${stamp}`;
    const helperTransport = createLiveTransport();
    await helperTransport.connect(LIVE_WS_URL);
    const helperClient = new ScProtocolClient(helperTransport);
    const helperKeynodes = new KeynodeCache(helperClient);
    const toCleanup = new Set<number>();

    const errorsA: ScServerError[] = [];
    const errorsB: ScServerError[] = [];
    const engineA = new OstisSyncEngine({
      webSocketFactory: createNodeWebSocket,
      workspaceIdtf: wsIdtf,
      eventBatchDelayMs: 120,
      eventMaxBatchWaitMs: 400,
      onProtocolError: (e) => errorsA.push(e),
    });
    const engineB = new OstisSyncEngine({
      webSocketFactory: createNodeWebSocket,
      workspaceIdtf: wsIdtf,
      eventBatchDelayMs: 120,
      eventMaxBatchWaitMs: 400,
      onProtocolError: (e) => errorsB.push(e),
    });

    const waitUntil = async (cond: () => boolean, label: string, timeoutMs = 4_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!cond() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(cond(), `Timed out waiting for live Phase 2.3 condition: ${label}`);
    };

    try {
      // Pre-create isolated workspace structure so both live clients watch it from connect()
      const wsResolved = await helperKeynodes.resolveKeynodes([{ idtf: wsIdtf, elType: ScType.ConstNodeStructure }]);
      const wsAddr = wsResolved.get(wsIdtf)!;
      assert.ok(wsAddr > 0);
      toCleanup.add(wsAddr);

      await Promise.all([engineA.connect(LIVE_WS_URL), engineB.connect(LIVE_WS_URL)]);
      assert.equal(engineA.workspaceAddr, wsAddr);
      assert.equal(engineB.workspaceAddr, wsAddr);

      const storeA = new DocumentSessionStore(createDocument());
      const storeB = new DocumentSessionStore(createDocument());
      const deltasA: ScMemoryDelta[] = [];
      const deltasB: ScMemoryDelta[] = [];
      engineA.subscribeDelta((d) => {
        deltasA.push(d);
        const res = storeA.applyExternalDelta(d, { recordInHistory: false });
        assert.deepEqual(res.warnings, [], `Live A applyExternalDelta warnings: ${res.warnings.join('; ')}`);
      });
      engineB.subscribeDelta((d) => {
        deltasB.push(d);
        const res = storeB.applyExternalDelta(d, { recordInHistory: false });
        assert.deepEqual(res.warnings, [], `Live B applyExternalDelta warnings: ${res.warnings.join('; ')}`);
      });

      // 1. C1: Client A pushes contour `c1` with child `n1`, link `l1`, pair `n1 -> l1`, empty contour `cEmpty`, and `nMove`
      const docA = storeA.getDocument();
      const c1 = createContour(docA, {
        points: [
          { x: 0, y: 0 },
          { x: 160, y: 0 },
          { x: 160, y: 120 },
          { x: 0, y: 120 },
        ],
        systemIdtf: `live_p23_c1_${stamp}`,
        mainIdtfs: { lang_ru: `Контур ${stamp}` },
      });
      const n1 = createNode(docA, {
        parentId: c1.id,
        scType: ScType.ConstNodeClass.value,
        systemIdtf: `live_p23_n1_${stamp}`,
        mainIdtfs: { lang_ru: `Понятие ${stamp}` },
      });
      const l1 = createNode(docA, {
        scType: ScType.ConstNodeLink.value,
        content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'live-p23-v1' },
      });
      const p1 = createPair(docA, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: l1.id });
      const cEmpty = createContour(docA, {
        points: [
          { x: 220, y: 0 },
          { x: 380, y: 0 },
          { x: 380, y: 120 },
          { x: 220, y: 120 },
        ],
        systemIdtf: `live_p23_empty_${stamp}`,
      });
      const nMove = createNode(docA, {
        scType: ScType.ConstNode.value,
        systemIdtf: `live_p23_move_${stamp}`,
        mainIdtfs: { lang_ru: `Переносимый ${stamp}` },
      });

      const repA = await engineA.pushProjection(projectDocumentSemantics(docA));
      storeA.bindScAddrs(repA.assignedAddrs);
      for (const addr of repA.assignedAddrs.values()) toCleanup.add(addr);
      const c1Addr = repA.assignedAddrs.get(c1.id)!;
      const n1Addr = repA.assignedAddrs.get(n1.id)!;
      const l1Addr = repA.assignedAddrs.get(l1.id)!;
      const p1Addr = repA.assignedAddrs.get(p1.id)!;
      const cEmptyAddr = repA.assignedAddrs.get(cEmpty.id)!;
      const nMoveAddr = repA.assignedAddrs.get(nMove.id)!;

      await waitUntil(
        () => projectDocumentSemantics(storeB.getDocument()).elements.size === 6,
        'Client B receives all 6 elements including contour child',
      );
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(deltasA.length, 0, 'Client A must receive 0 echo deltas on live push');

      const docB = storeB.getDocument();
      assert.deepEqual(validateDocument(docB), []);
      const projB0 = projectDocumentSemantics(docB);
      const bC1 = [...projB0.elements.values()].find((e) => e.scAddr === c1Addr)!;
      const bN1 = [...projB0.elements.values()].find((e) => e.scAddr === n1Addr)!;
      const bL1 = [...projB0.elements.values()].find((e) => e.scAddr === l1Addr)!;
      const bP1 = [...projB0.elements.values()].find((e) => e.scAddr === p1Addr)!;
      assert.equal(bC1.kind, 'contour', 'Live C1: c1 must arrive as contour on Client B');
      assert.equal(bN1.parentId, bC1.id, 'Live C1: child n1 must arrive inside c1 on Client B');
      assert.deepEqual(bN1.memberContourIds, [bC1.id]);
      assert.equal(bL1.content?.data, 'live-p23-v1');
      assert.equal(bP1.kind, 'pair');
      assert.equal(bP1.beginId, bN1.id);
      assert.equal(bP1.endId, bL1.id);

      // 2. C1: Client A moves `nMove` into previously empty `cEmpty` -> Client B promotes `cEmpty` & keeps `nMove` inside!
      const prevA = projectDocumentSemantics(docA);
      nMove.parentId = cEmpty.id;
      const nextA = projectDocumentSemantics(docA);
      await engineA.applyDelta(computeSemanticDelta(prevA, nextA, { ignoreScAddr: true }), {
        projection: nextA,
        previousProjection: prevA,
      });

      await waitUntil(() => {
        const els = [...projectDocumentSemantics(docB).elements.values()];
        const ce = els.find((e) => e.scAddr === cEmptyAddr);
        const nm = els.find((e) => e.scAddr === nMoveAddr);
        return ce?.kind === 'contour' && nm?.parentId === ce.id;
      }, 'Client B promotes empty contour and moves nMove inside');
      assert.deepEqual(validateDocument(docB), []);

      // 3. Live `BeforeChangeLinkContent`: Client B updates link `l1` -> Client A receives 'live-p23-v2' with 0 echo on B!
      const prevB = projectDocumentSemantics(docB);
      const deltasBCountBefore = deltasB.length;
      const docBL1 = docB.elements.get(bL1.id)!;
      if (docBL1.kind === 'node') docBL1.content = { ...docBL1.content, data: 'live-p23-v2' };
      const nextB = projectDocumentSemantics(docB);
      await engineB.applyDelta(computeSemanticDelta(prevB, nextB, { ignoreScAddr: true }), {
        projection: nextB,
        previousProjection: prevB,
      });
      await waitUntil(
        () => projectDocumentSemantics(docA).elements.get(l1.id)?.content?.data === 'live-p23-v2',
        'Client A receives live BeforeChangeLinkContent update from Client B',
      );
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(deltasB.length, deltasBCountBefore, 'Client B must receive 0 echo deltas from its link edit');

      // 4. C2 + M9: External deletion of `aux_link` (`nrel_main_idtf`) on normal node `nMove` + edit of `nrel_system_identifier`
      const mainMoveRec = engineA.ledger.getMainIdtfRecord(nMove.id, 'lang_ru')!;
      assert.ok(mainMoveRec !== undefined && mainMoveRec.linkAddr > 0);
      await helperClient.deleteElements([mainMoveRec.linkAddr]);
      await waitUntil(
        () => Object.keys(projectDocumentSemantics(docA).elements.get(nMove.id)?.mainIdtfs ?? {}).length === 0,
        'Live C2: Client A clears mainIdtfs on external aux_link deletion',
      );
      assert.equal(engineA.ledger.isAuxAddr(mainMoveRec.linkAddr), false);

      const sysMoveRec = engineA.ledger.getSystemIdtfRecord(nMove.id)!;
      assert.ok(sysMoveRec !== undefined && sysMoveRec.linkAddr > 0);
      const renamedIdtf = `live_p23_moved_renamed_${stamp}`;
      await helperClient.setLinkContents([{ addr: sysMoveRec.linkAddr, type: 'string', data: renamedIdtf }]);
      await waitUntil(
        () => projectDocumentSemantics(docA).elements.get(nMove.id)?.systemIdtf === renamedIdtf,
        'Live M9: Client A updates systemIdtf on external nrel_system_identifier edit',
      );

      // 5. C8: Live external deletion of `workspace` node resets `engineA.workspaceAddr` and invalidates `keynodes`!
      assert.equal(await engineA.keynodes.findKeynode(wsIdtf), wsAddr);
      await helperClient.deleteElements([wsAddr]);
      toCleanup.delete(wsAddr);
      await waitUntil(
        () => engineA.workspaceAddr === null && engineB.workspaceAddr === null,
        'Live C8: both clients reset workspaceAddr to null when workspace is externally erased',
      );
      assert.equal(engineA.keynodes.getCached(wsIdtf), undefined);
      assert.equal(engineB.keynodes.getCached(wsIdtf), undefined);

      assert.equal(errorsA.length, 0);
      assert.equal(errorsB.length, 0);
    } finally {
      await engineA.dispose();
      await engineB.dispose();
      assert.equal(engineA.eventBridge.activeSubscriptionCount, 0, '0 leaked subscriptions on Client A');
      assert.equal(engineB.eventBridge.activeSubscriptionCount, 0, '0 leaked subscriptions on Client B');
      if (toCleanup.size > 0) {
        try {
          await helperClient.deleteElements([...toCleanup]);
        } catch (cleanupErr) {
          void cleanupErr;
        }
      }
      await helperTransport.disconnect();
    }
  },
);

test(
  'Live smoke (Phase 2.4): ActionRunner full lifecycle (nrel_result, 1-RTT O3 priority, m1 single arc, m2 rejects link/arc) & C1 mid-action drop orphan cleanup',
  { skip: SKIP_REASON },
  async () => {
    const stamp = Date.now();
    const toCleanup = new Set<number>();

    const sockets: WebSocket[] = [];
    const trackingFactory = (url: string): WebSocketLike => {
      const ws = new WebSocket(url);
      sockets.push(ws);
      return ws as unknown as WebSocketLike;
    };

    const agentTransport = createLiveTransport();
    await agentTransport.connect(LIVE_WS_URL);
    const agentClient = new ScProtocolClient(agentTransport);
    const agentKeynodes = new KeynodeCache(agentClient);

    const engine = new OstisSyncEngine({
      webSocketFactory: trackingFactory,
      autoWatch: false,
      establishSessionMarker: false,
      transportOptions: { autoReconnect: true, reconnectBaseDelayMs: 100, reconnectMaxDelayMs: 250 },
    });

    let agentSubId: number | null = null;
    const unsubs: Array<() => void> = [];

    try {
      await engine.connect(LIVE_WS_URL);
      const core = await agentKeynodes.findKeynodes([
        'action',
        'action_initiated',
        'action_finished',
        'action_finished_successfully',
        'action_finished_with_error',
        'nrel_result',
        'nrel_main_idtf',
        'lang_ru',
      ]);
      const actionRoot = core.get('action')!;
      const actionInitiated = core.get('action_initiated')!;
      const actionFinished = core.get('action_finished')!;
      const actionOk = core.get('action_finished_successfully')!;
      const actionErr = core.get('action_finished_with_error')!;
      const nrelResult = core.get('nrel_result')!;
      const nrelMainIdtf = core.get('nrel_main_idtf')!;
      const langRu = core.get('lang_ru')!;

      const actionClsIdtf = `action_live_p24_${stamp}`;
      const [actionClsAddr] = await agentClient.queryKeynodes([
        { command: 'resolve', idtf: actionClsIdtf, elType: ScType.ConstNodeClass },
      ]);
      toCleanup.add(actionClsAddr!);

      // Seed result structure + invalid m2 targets (ConstNodeLink & ConstPermPosArc).
      const seeded = await agentClient.createElements([
        { el: 'node', type: ScType.ConstNodeStructure },
        { el: 'node', type: ScType.ConstNodeClass },
        { el: 'link', type: ScType.ConstNodeLink, content: `Живой результат ${stamp}`, contentType: 'string' },
        { el: 'edge', type: ScType.ConstCommonArc, src: { type: 'ref', value: 1 }, trg: { type: 'ref', value: 2 } },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelMainIdtf },
          trg: { type: 'ref', value: 3 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: langRu },
          trg: { type: 'ref', value: 2 },
        },
        { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 0 }, trg: { type: 'ref', value: 1 } },
        { el: 'node', type: ScType.ConstNode },
        { el: 'link', type: ScType.ConstNodeLink, content: 'm2_bad_link', contentType: 'string' },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: actionRoot },
          trg: { type: 'ref', value: 7 },
        },
      ]);
      for (const a of seeded) toCleanup.add(a);
      const resultStruct = seeded[0]!;
      const resConcept = seeded[1]!;
      const argNode = seeded[7]!;
      const badLinkAddr = seeded[8]!;
      const badArcAddr = seeded[9]!;

      // 1. m2 live verification: ConstNodeLink and ConstPermPosArc rejected with VALIDATION_ERROR.
      for (const badTarget of [badLinkAddr, badArcAddr]) {
        await assert.rejects(
          () => engine.runAction(badTarget),
          (err: unknown) =>
            err instanceof ScServerError &&
            err.code === 'VALIDATION_ERROR' &&
            /constant non-link sc-node/.test(err.message),
        );
      }

      // 2. Subscribe simulated live sc-agent to `action_initiated` outgoing arcs.
      let agentMode: 'with_error_and_result' | 'ok_only' | 'stall' = 'with_error_and_result';
      let stalledActionAddr: number | null = null;
      const [subId] = await agentClient.createEvents([
        { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: actionInitiated },
      ]);
      agentSubId = subId!;
      unsubs.push(
        agentClient.subscribeEvent((frame) => {
          if (frame.eventId !== agentSubId) return;
          const actAddr = frame.otherAddr;
          if (actAddr <= 0) return;
          toCleanup.add(actAddr);
          if (agentMode === 'stall') {
            stalledActionAddr = actAddr;
            return;
          }
          if (agentMode === 'with_error_and_result') {
            void agentClient
              .createElements([
                {
                  el: 'edge',
                  type: ScType.ConstCommonArc,
                  src: { type: 'addr', value: actAddr },
                  trg: { type: 'addr', value: resultStruct },
                },
                {
                  el: 'edge',
                  type: ScType.ConstPermPosArc,
                  src: { type: 'addr', value: nrelResult },
                  trg: { type: 'ref', value: 0 },
                },
                {
                  el: 'edge',
                  type: ScType.ConstPermPosArc,
                  src: { type: 'addr', value: actionOk },
                  trg: { type: 'addr', value: actAddr },
                },
                {
                  el: 'edge',
                  type: ScType.ConstPermPosArc,
                  src: { type: 'addr', value: actionErr },
                  trg: { type: 'addr', value: actAddr },
                },
                {
                  el: 'edge',
                  type: ScType.ConstPermPosArc,
                  src: { type: 'addr', value: actionFinished },
                  trg: { type: 'addr', value: actAddr },
                },
              ])
              .then((ids) => {
                for (const id of ids) toCleanup.add(id);
              });
          } else {
            void agentClient
              .createElements([
                {
                  el: 'edge',
                  type: ScType.ConstPermPosArc,
                  src: { type: 'addr', value: actionOk },
                  trg: { type: 'addr', value: actAddr },
                },
                {
                  el: 'edge',
                  type: ScType.ConstPermPosArc,
                  src: { type: 'addr', value: actionFinished },
                  trg: { type: 'addr', value: actAddr },
                },
              ])
              .then((ids) => {
                for (const id of ids) toCleanup.add(id);
              });
          }
        }),
      );

      // 3. Live O3 priority (`with_error > successfully`) + nrel_result structure pull with lang_ru mainIdtf!
      const res = await engine.runAction(actionClsIdtf, { args: [argNode], timeoutMs: 10_000 });
      assert.equal(res.status, 'with_error', 'Live O3: with_error must take priority over successfully');
      assert.equal(res.resultAddr, resultStruct);
      assert.ok(res.resultPull !== undefined);
      const pulledConcept = [...res.resultPull.projection.elements.values()].find((e) => e.scAddr === resConcept);
      assert.ok(pulledConcept !== undefined);
      assert.equal(pulledConcept.mainIdtfs['lang_ru'], `Живой результат ${stamp}`);

      // 4. m1 live verification: runAction('action') creates strictly 1 membership arc from `action`.
      agentMode = 'ok_only';
      const m1Res = await engine.runAction('action', { timeoutMs: 10_000, pullResult: false });
      assert.equal(m1Res.status, 'successfully');
      const arcsFromAction = await agentClient.searchByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'addr', value: actionRoot },
            { type: 'type', value: ScType.VarPermPosArc, alias: '_a' },
            { type: 'addr', value: m1Res.actionAddr },
          ],
        ],
      });
      assert.equal(arcsFromAction.length, 1, 'Live m1: runAction("action") must create strictly 1 arc from action');

      // 5. C1 live verification: mid-action socket drop hands orphaned eventId to reconnect reconciliation!
      agentMode = 'stall';
      let orphanedEventId: number | null = null;
      const origCreateEvents = engine.client.createEvents.bind(engine.client);
      engine.client.createEvents = (async (specs, opts) => {
        const ids = await origCreateEvents(specs, opts);
        if (ids.length === 1) orphanedEventId = ids[0]!;
        return ids;
      }) as typeof engine.client.createEvents;

      const destroyedIds: number[] = [];
      const origDestroyEvents = engine.client.destroyEvents.bind(engine.client);
      engine.client.destroyEvents = (async (ids, opts) => {
        destroyedIds.push(...ids);
        return origDestroyEvents(ids, opts);
      }) as typeof engine.client.destroyEvents;

      const stalledPromise = engine.runAction(actionClsIdtf, { timeoutMs: 15_000 });
      void stalledPromise.catch(() => undefined);

      const waitDeadline = Date.now() + 5_000;
      while ((orphanedEventId === null || stalledActionAddr === null) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(orphanedEventId !== null && isValidScEventId(orphanedEventId));

      // Force abrupt WebSocket drop mid-action!
      const liveSock = sockets[sockets.length - 1]!;
      liveSock.close(1000, 'simulate mid-action drop');

      await assert.rejects(
        () => stalledPromise,
        (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
      );

      // Wait for automatic reconnect + C1 orphan cleanup!
      const reconDeadline = Date.now() + 8_000;
      while ((engine.status !== 'connected' || !destroyedIds.includes(orphanedEventId)) && Date.now() < reconDeadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      await engine.whenReady();
      assert.equal(engine.status, 'connected');
      assert.ok(
        destroyedIds.includes(orphanedEventId),
        `Live C1: reconnect must destroy orphaned eventId=${orphanedEventId}, saw destroyed=${JSON.stringify(destroyedIds)}`,
      );

      // Verify server truly stopped delivering frames for `orphanedEventId`!
      const leakedFrames: ScWireEventFrame[] = [];
      unsubs.push(
        engine.client.subscribeEvent((f) => {
          if (f.eventId === orphanedEventId) leakedFrames.push(f);
        }),
      );
      const [probeArc] = await agentClient.createElements([
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: actionOk },
          trg: { type: 'addr', value: stalledActionAddr! },
        },
      ]);
      toCleanup.add(probeArc!);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(leakedFrames.length, 0, 'Live C1: destroyed orphan subscription must deliver 0 frames');
    } finally {
      for (const u of unsubs) u();
      if (agentSubId !== null) {
        try {
          await agentClient.destroyEvents([agentSubId]);
        } catch (cleanupErr) {
          void cleanupErr;
        }
      }
      await engine.dispose();
      if (toCleanup.size > 0) {
        try {
          await agentClient.deleteElements([...toCleanup]);
        } catch (cleanupErr) {
          void cleanupErr;
        }
      }
      await agentTransport.disconnect();
    }
  },
);

test(
  'Live smoke (Phase 2.4): transitive M1 listActionClasses (3-hop + ConstNodeLink/arc filter) & all 3 TEMPLATE_PRESETS on live starter-kb',
  { skip: SKIP_REASON },
  async () => {
    const stamp = Date.now();
    const toCleanup = new Set<number>();

    const helperTransport = createLiveTransport();
    await helperTransport.connect(LIVE_WS_URL);
    const helperClient = new ScProtocolClient(helperTransport);
    const helperKeynodes = new KeynodeCache(helperClient);

    const engine = new OstisSyncEngine({
      webSocketFactory: createNodeWebSocket,
      autoWatch: false,
      establishSessionMarker: false,
    });

    try {
      await engine.connect(LIVE_WS_URL);
      const kn = await helperKeynodes.findKeynodes(['action', 'nrel_inclusion', 'nrel_main_idtf', 'lang_ru']);
      const actionAddr = kn.get('action')!;
      const nrelInc = kn.get('nrel_inclusion')!;
      const nrelMain = kn.get('nrel_main_idtf')!;
      const langRu = kn.get('lang_ru')!;

      // Seed 3-hop `action => hop1 => hop2 => hop3` + decoy ConstNodeLink & ConstPermPosArc.
      const idtf1 = `action_live_m1_z_${stamp}`;
      const idtf2 = `action_live_m1_m_${stamp}`;
      const idtf3 = `action_live_m1_a_${stamp}`;
      const [hop1, hop2, hop3] = await helperClient.queryKeynodes([
        { command: 'resolve', idtf: idtf1, elType: ScType.ConstNodeClass },
        { command: 'resolve', idtf: idtf2, elType: ScType.ConstNodeClass },
        { command: 'resolve', idtf: idtf3, elType: ScType.ConstNodeClass },
      ]);
      toCleanup.add(hop1!);
      toCleanup.add(hop2!);
      toCleanup.add(hop3!);

      const extras = await helperClient.createElements([
        // decoy ConstNodeLink + ConstPermPosArc attached via nrel_inclusion to `action`
        { el: 'link', type: ScType.ConstNodeLink, content: `decoy_link_${stamp}`, contentType: 'string' },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: actionAddr },
          trg: { type: 'ref', value: 0 },
        },
        // nrel_inclusion chains: action => decoyLink, action => decoyArc, action => hop1 => hop2 => hop3
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: actionAddr },
          trg: { type: 'ref', value: 0 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelInc },
          trg: { type: 'ref', value: 2 },
        },
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: actionAddr },
          trg: { type: 'ref', value: 1 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelInc },
          trg: { type: 'ref', value: 4 },
        },
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: actionAddr },
          trg: { type: 'addr', value: hop1! },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelInc },
          trg: { type: 'ref', value: 6 },
        },
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: hop1! },
          trg: { type: 'addr', value: hop2! },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelInc },
          trg: { type: 'ref', value: 8 },
        },
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: hop2! },
          trg: { type: 'addr', value: hop3! },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelInc },
          trg: { type: 'ref', value: 10 },
        },
        // Main_idtf starting with `000_` guarantees `hop3` sorts first across all OS locales (Latin & Cyrillic).
        { el: 'link', type: ScType.ConstNodeLink, content: `000_Живой_3_${stamp}`, contentType: 'string' },
        {
          el: 'edge',
          type: ScType.ConstCommonArc,
          src: { type: 'addr', value: hop3! },
          trg: { type: 'ref', value: 12 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: nrelMain },
          trg: { type: 'ref', value: 13 },
        },
        {
          el: 'edge',
          type: ScType.ConstPermPosArc,
          src: { type: 'addr', value: langRu },
          trg: { type: 'ref', value: 12 },
        },
      ]);
      for (const a of extras) toCleanup.add(a);
      const decoyLink = extras[0]!;
      const decoyArc = extras[1]!;

      // 1. M1 live: finds all 3 hops, excludes ConstNodeLink & ConstPermPosArc, sorts BEFORE slicing!
      const allClasses = await engine.listActionClasses({ limit: 64 });
      const foundIds = new Set(allClasses.map((c) => c.systemIdtf));
      assert.equal(foundIds.has(idtf1), true, 'Live M1: must find 1-hop subclass');
      assert.equal(foundIds.has(idtf2), true, 'Live M1: must find 2-hop subclass');
      assert.equal(foundIds.has(idtf3), true, 'Live M1: must find 3-hop subclass');
      assert.equal(
        allClasses.some((c) => c.addr === decoyLink || c.addr === decoyArc),
        false,
        'Live M1: must exclude ConstNodeLink and ConstPermPosArc',
      );
      const top1 = await engine.listActionClasses({ limit: 1 });
      assert.equal(top1.length, 1);
      assert.equal(top1[0]!.systemIdtf, idtf3, 'Live M1: limit=1 must return alphabetically first 3-hop class');

      // 2. All 3 TEMPLATE_PRESETS against live starter-kb (`ostis_studio_workspace`, `action`, `concept_ostis_system`):
      // Preset 0: `ostis_studio_workspace _-> _el;;`
      const preset0 = await engine.searchByTemplate({ kind: 'scs', scs: 'ostis_studio_workspace _-> _el;;' });
      const p0Idtfs = new Set([...preset0.projection.elements.values()].map((e) => e.systemIdtf));
      assert.ok(preset0.matches.length >= 3, 'Live Preset 0 must match starter-kb workspace members');
      assert.equal(p0Idtfs.has('concept_ostis_system'), true);
      assert.equal(p0Idtfs.has('concept_knowledge_base'), true);
      assert.equal(p0Idtfs.has('concept_sc_agent'), true);

      // Preset 1 (fixed M6 default): `action _=> nrel_inclusion:: _subclass;;`
      const preset1 = await engine.searchByTemplate({ kind: 'scs', scs: 'action _=> nrel_inclusion:: _subclass;;' });
      assert.ok(preset1.matches.length >= 1, 'Live Preset 1 must match nrel_inclusion subclasses of action');
      assert.ok([...preset1.projection.elements.values()].some((e) => e.systemIdtf === idtf1));

      // Preset 2: `_class _-> concept_ostis_system;;`
      const preset2 = await engine.searchByTemplate({ kind: 'scs', scs: '_class _-> concept_ostis_system;;' });
      assert.ok(preset2.matches.length >= 1, 'Live Preset 2 must match incoming classes/structures');
      assert.ok([...preset2.projection.elements.values()].some((e) => e.systemIdtf === 'ostis_studio_workspace'));

      // Live parity check for the 3 negative SCs template rules (missing `;;`, unknown const, single `:`).
      await assert.rejects(
        () => engine.searchByTemplate({ kind: 'scs', scs: 'ostis_studio_workspace _-> _el' }),
        (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR',
      );
      await assert.rejects(
        () => engine.searchByTemplate({ kind: 'scs', scs: `nonexistent_live_${stamp} _-> _el;;` }),
        (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR',
      );
      await assert.rejects(
        () => engine.searchByTemplate({ kind: 'scs', scs: 'action _=> nrel_inclusion: _subclass;;' }),
        (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR',
      );
    } finally {
      await engine.dispose();
      if (toCleanup.size > 0) {
        try {
          await helperClient.deleteElements([...toCleanup]);
        } catch (cleanupErr) {
          void cleanupErr;
        }
      }
      await helperTransport.disconnect();
    }
  },
);
