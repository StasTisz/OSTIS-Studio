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
import { createBus, createContour, createDocument, createNode, createPair, NO_PARENT } from '../src/core/document.ts';
import { topoSort } from '../src/core/graph.ts';
import { computeSemanticDelta, projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/scType.ts';
import { DocumentSessionStore } from '../src/input/documentSessionStore.ts';
import { AuxAddrLedger } from '../src/ostis/auxAddrLedger.ts';
import { GraphPuller } from '../src/ostis/graphPuller.ts';
import { GraphPusher } from '../src/ostis/graphPusher.ts';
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
  readonly onProtocolError?: (error: ScServerError) => void;
}): WsTransport {
  return new WsTransport({
    webSocketFactory: createNodeWebSocket,
    connectTimeoutMs: options?.connectTimeoutMs,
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

      assert.ok(totalElements >= 1_500, `Expected >= 1500 live elements round-tripped, got ${totalElements}`);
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
      assert.equal(settledNonLink[0]!.ok, false);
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

      // Note: `sc-machine.ini` uses `term_separators = " _"` so hyphenated "OSTIS-система" indexes under "OSTIS",
      // while "База знаний" indexes under both "База" and "знаний"!
      const cyrHits = await puller.searchByText('База');
      assert.ok(cyrHits.some((h) => h.systemIdtf === 'concept_knowledge_base'));
      const ostisHits = await puller.searchByText('OSTIS');
      assert.ok(ostisHits.some((h) => h.systemIdtf === 'concept_ostis_system'));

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
      const pulled = await puller.pullStructure(wsIdtf);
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

      // 3. Live incremental delta: in-place mainIdtf edit, type erase+recreate, delete + Ctrl+Z resurrection
      for (const [id, addr] of rep0.assignedAddrs) {
        const el = doc.elements.get(id);
        if (el !== undefined) el.scAddr = addr;
      }
      const synced0 = projectDocumentSemantics(doc);
      const ruLinkBefore = pushLedger.getMainIdtfRecord(nMain.id, 'lang_ru')!.linkAddr;
      const oldSubAddr = nSub.scAddr!;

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
      assert.ok(newSubAddr > 0 && newSubAddr !== oldSubAddr);

      // Delete `lUrl` then resurrect with dead `scAddr` (Ctrl+Z tombstone on live server!)
      for (const [id, addr] of rep1.assignedAddrs) {
        const el = doc.elements.get(id);
        if (el !== undefined) el.scAddr = addr;
      }
      const synced1 = projectDocumentSemantics(doc);
      const deadUrlAddr = lUrl.scAddr!;
      doc.elements.delete(lUrl.id);
      const projDel = projectDocumentSemantics(doc);
      await pusher.pushDelta(computeSemanticDelta(synced1, projDel, { ignoreScAddr: true }), projDel, {
        workspaceIdtf: wsIdtf,
        previousProjection: synced1,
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
      assert.ok(freshUrlAddr > 0 && freshUrlAddr !== deadUrlAddr);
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
