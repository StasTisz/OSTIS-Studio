/*
 * Unit tests for `ScProtocolClient`, `wireCodec`, and `KeynodeCache`:
 * covers all 9 working commands, empty-batch short-circuit, error normalization (`{}` / `status: false`),
 * `content` index-shift realignment, `5.0` float serialization, `events` mutex queue, `eventId === 0`,
 * read-only vs resolve keynode split, restart detection, and `standards/keynodes.lock.json` parity.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SC_TYPE_CONST, SC_TYPE_NODE, SC_TYPE_VAR, ScType } from '../src/core/scType.ts';
import { CORE_SYSTEM_KEYNODE_IDTFS, KeynodeCache, WELL_KNOWN_KEYNODE_TYPES } from '../src/ostis/keynodeCache.ts';
import { ScProtocolClient } from '../src/ostis/protocolClient.ts';
import {
  isValidScEventId,
  SC_EVENT_TYPE,
  SC_LINK_CONTENT_TYPE,
  ScServerError,
  WS_READY_STATE,
  type ScWireEventFrame,
} from '../src/ostis/types.ts';
import { formatJsonFloatLiteral, normalizeWireErrors, realignShiftedBatchPayload } from '../src/ostis/wireCodec.ts';
import { WsTransport } from '../src/ostis/wsTransport.ts';
import {
  FakeScheduler,
  flushMicrotasks,
  MockWebSocket,
  replyHandshakeProbe,
  type CapturedWireFrame,
} from './helpers/mockScSocket.ts';
import { MockScMemory } from './helpers/mockScMemory.ts';

async function createConnectedProtocol(
  handler: (frame: CapturedWireFrame, socket: MockWebSocket, raw: string) => void,
): Promise<{ transport: WsTransport; client: ScProtocolClient; socket: MockWebSocket }> {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;
  let connected = false;

  const transport = new WsTransport({
    scheduler,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      socket.onSend = (raw, frame, ws) => {
        if (!connected && replyHandshakeProbe(ws, frame, 100)) {
          connected = true;
          return;
        }
        handler(frame, ws, raw);
      };
      return socket;
    },
  });

  await transport.connect('ws://localhost:8090');
  // Clear handshake probe frame so tests inspect only command frames.
  socket.sentFrames.length = 0;
  socket.sentRawFrames.length = 0;

  return { transport, client: new ScProtocolClient(transport), socket };
}

test('ScProtocolClient short-circuits all empty batches without sending any WebSocket frame', async () => {
  const { client, socket, transport } = await createConnectedProtocol(() => {
    throw new Error('Empty batch must NEVER hit the wire');
  });

  assert.deepEqual(await client.checkElements([]), []);
  assert.deepEqual(await client.createElements([]), []);
  assert.deepEqual(await client.createElementsByScs([]), []);
  assert.equal(await client.deleteElements([]), true);
  assert.deepEqual(await client.setLinkContents([]), []);
  assert.deepEqual(await client.setLinkContentsSettled([]), []);
  assert.deepEqual(await client.getLinkContents([]), []);
  assert.deepEqual(await client.getLinkContentsSettled([]), []);
  assert.deepEqual(await client.searchLinksByContents([]), []);
  assert.deepEqual(await client.searchLinksByContentSubstrings([]), []);
  assert.deepEqual(await client.searchLinkContentsByContentSubstrings([]), []);
  assert.deepEqual(await client.queryKeynodes([]), []);
  assert.deepEqual(await client.searchByTemplate({ kind: 'triples', triples: [] }), []);
  assert.equal(await client.generateByTemplate({ kind: 'triples', triples: [] }), null);
  assert.deepEqual(await client.createEvents([]), []);
  assert.equal(await client.destroyEvents([]), true);

  assert.equal(socket.sentFrames.length, 0);
  await transport.disconnect();
});

test('ScProtocolClient normalizes sc-server error variants ({}, status: 0, string, array) safely', async () => {
  assert.deepEqual(normalizeWireErrors([]), []);
  assert.deepEqual(normalizeWireErrors(''), []);
  assert.deepEqual(normalizeWireErrors({}), []);
  assert.deepEqual(normalizeWireErrors(null), []);
  assert.deepEqual(normalizeWireErrors(undefined), []);
  assert.deepEqual(normalizeWireErrors('Fatal server error'), [{ message: 'Fatal server error' }]);
  assert.deepEqual(normalizeWireErrors({ ref: 2, message: 'Bad element' }), [{ ref: 2, message: 'Bad element' }]);
  assert.deepEqual(normalizeWireErrors([{ ref: 0, message: 'A' }, { message: 'B' }]), [
    { ref: 0, message: 'A' },
    { message: 'B' },
  ]);

  let mode: 'emptyObjOk' | 'statusZeroNoErr' | 'stringErr' | 'objErr' | 'lenMismatch' = 'emptyObjOk';

  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    if (mode === 'emptyObjOk') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [ScType.ConstNode.value], errors: {} });
    } else if (mode === 'statusZeroNoErr') {
      ws.simulateJsonMessage({ id: frame.id, status: 0, event: 0, payload: [ScType.ConstNode.value], errors: [] });
    } else if (mode === 'stringErr') {
      ws.simulateJsonMessage({ id: frame.id, status: 0, event: 0, payload: null, errors: 'Malformed payload' });
    } else if (mode === 'objErr') {
      ws.simulateJsonMessage({
        id: frame.id,
        status: 0,
        event: 0,
        payload: [],
        errors: { ref: 0, message: 'Invalid addr' },
      });
    } else {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [], errors: [] });
    }
  });

  // errors: {} with status: 1 succeeds without TypeError
  const okTypes = await client.checkElements([10]);
  assert.equal(okTypes[0]!.value, ScType.ConstNode.value);

  // status: 0 with errors: [] MUST reject (fixes ts-sc-client silent-success bug!)
  mode = 'statusZeroNoErr';
  await assert.rejects(
    () => client.checkElements([10]),
    (err: unknown) => err instanceof ScServerError && err.code === 'RPC_ERROR' && err.action === 'check_elements',
  );

  // string error
  mode = 'stringErr';
  await assert.rejects(
    () => client.checkElements([10]),
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'RPC_ERROR' && err.message.includes('Malformed payload'),
  );

  // object error
  mode = 'objErr';
  await assert.rejects(
    () => client.checkElements([10]),
    (err: unknown) =>
      err instanceof ScServerError &&
      err.code === 'RPC_ERROR' &&
      err.errors.length === 1 &&
      err.errors[0]!.ref === 0 &&
      err.errors[0]!.message === 'Invalid addr',
  );

  // length mismatch with status: 1 throws PROTOCOL_ERROR
  mode = 'lenMismatch';
  await assert.rejects(
    () => client.checkElements([10]),
    (err: unknown) => err instanceof ScServerError && err.code === 'PROTOCOL_ERROR',
  );

  await transport.disconnect();
});

test('ScProtocolClient emits raw JSON 5.0 for integer-valued float links in both content:set and create_elements', async () => {
  assert.equal(formatJsonFloatLiteral(5), '5.0');
  assert.equal(formatJsonFloatLiteral(-42), '-42.0');
  assert.equal(formatJsonFloatLiteral(0), '0.0');
  assert.equal(formatJsonFloatLiteral(-0), '0.0');
  assert.equal(formatJsonFloatLiteral(3.14159), '3.14159');
  assert.throws(() => formatJsonFloatLiteral(Number.NaN), ScServerError);
  assert.throws(() => formatJsonFloatLiteral(Number.POSITIVE_INFINITY), ScServerError);

  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'content') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [1, 1, 1, 1, 1], errors: [] });
    } else if (frame.type === 'create_elements') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [101, 102, 103, 104], errors: [] });
    }
  });

  await client.setLinkContents([
    { addr: 10, type: 'float', data: 5 },
    { addr: 11, type: 'float', data: -0 },
    { addr: 12, type: 'float', data: 3.25 },
    { addr: 13, type: 'int', data: 5 },
    { addr: 14, type: 'string', data: '"data":5.0 and __FLOAT__' },
  ]);

  const rawSet = socket.sentRawFrames[0]!;
  assert.ok(rawSet.includes('{"command":"set","type":"float","data":5.0,"addr":10}'), rawSet);
  assert.ok(rawSet.includes('{"command":"set","type":"float","data":0.0,"addr":11}'), rawSet);
  assert.ok(rawSet.includes('{"command":"set","type":"float","data":3.25,"addr":12}'), rawSet);
  assert.ok(rawSet.includes('{"command":"set","type":"int","data":5,"addr":13}'), rawSet);
  assert.ok(rawSet.includes(JSON.stringify('"data":5.0 and __FLOAT__')), rawSet);

  // Also test create_elements link items (sc-server ignores content_type and inspects JSON number type!)
  const addrs = await client.createElements([
    { el: 'link', type: ScType.ConstNodeLink, content: 7, contentType: 'float' },
    { el: 'link', type: ScType.ConstNodeLink, content: 0, contentType: SC_LINK_CONTENT_TYPE.Float },
    { el: 'link', type: ScType.ConstNodeLink, content: 7, contentType: 'int' },
    { el: 'link', type: ScType.ConstNodeLinkClass, content: 'Привет OSTIS', contentType: 'string' },
  ]);
  assert.deepEqual(addrs, [101, 102, 103, 104]);

  const rawCreate = socket.sentRawFrames[1]!;
  assert.ok(rawCreate.includes(`"content":7.0,"content_type":1`), rawCreate);
  assert.ok(rawCreate.includes(`"content":0.0,"content_type":1`), rawCreate);
  assert.ok(rawCreate.includes(`"content":7,"content_type":0`), rawCreate);
  assert.ok(rawCreate.includes(`"content":"Привет OSTIS","content_type":2`), rawCreate);

  // Reject non-integer int or NaN float BEFORE hitting wire
  await assert.rejects(
    () => client.setLinkContents([{ addr: 10, type: 'int', data: 1.5 }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.setLinkContents([{ addr: 10, type: 'float', data: Number.NaN }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );

  await transport.disconnect();
});

test('ScProtocolClient compensates for sc-server content index-shift on partial batch errors', async () => {
  // Pure helper verification
  const realigned = realignShiftedBatchPayload(
    4,
    [
      { value: 'zero', type: 'string' },
      { value: 'two', type: 'string' },
    ],
    [
      { ref: 1, message: 'Addr 20 is not a link' },
      { ref: 3, message: 'Addr 40 does not exist' },
    ],
    true,
    (v) => v.value,
  );
  assert.deepEqual(realigned, [
    { ok: true, value: 'zero' },
    { ok: false, error: 'Addr 20 is not a link' },
    { ok: true, value: 'two' },
    { ok: false, error: 'Addr 40 does not exist' },
  ]);

  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    const reqs = frame.payload as Array<{ command: string }>;
    if (reqs[0]!.command === 'get') {
      // Simulate ref-attributed shifted payload (note: live 0.10.2 non-link/deleted crashes without ref are covered by C7 bisection tests!)
      ws.simulateJsonMessage({
        id: frame.id,
        status: 0,
        event: 0,
        payload: [
          { value: 'first', type: 'string' },
          { value: 42, type: 'int' },
        ],
        errors: [
          [1, ['Unreadable content stream']],
          [3, ['Invalid link payload']],
        ],
      });
    } else {
      ws.simulateJsonMessage({
        id: frame.id,
        status: 0,
        event: 0,
        payload: [1, 1],
        errors: [[1, ['Float expected']]],
      });
    }
  });

  // Settled get realigns all 4 positions accurately
  const getOutcomes = await client.getLinkContentsSettled([10, 20, 30, 40]);
  assert.deepEqual(getOutcomes, [
    { ok: true, value: { type: 'string', value: 'first' } },
    { ok: false, error: 'Unreadable content stream' },
    { ok: true, value: { type: 'int', value: 42 } },
    { ok: false, error: 'Invalid link payload' },
  ]);

  // Strict get throws RPC_ERROR instead of returning shifted data!
  await assert.rejects(
    () => client.getLinkContents([10, 20, 30, 40]),
    (e: unknown) => e instanceof ScServerError && e.code === 'RPC_ERROR' && e.errors.length === 2,
  );

  // Settled set realigns all 3 positions accurately
  const setOutcomes = await client.setLinkContentsSettled([
    { addr: 10, type: 'string', data: 'a' },
    { addr: 20, type: 'float', data: 5 },
    { addr: 30, type: 'int', data: 9 },
  ]);
  assert.deepEqual(setOutcomes, [
    { ok: true, value: true },
    { ok: false, error: 'Float expected' },
    { ok: true, value: true },
  ]);

  await transport.disconnect();
});

test('ScProtocolClient pre-validates create_elements ScTypes and strict topological ref < index', async () => {
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    const items = frame.payload as unknown[];
    ws.simulateJsonMessage({
      id: frame.id,
      status: 1,
      event: 0,
      payload: items.map((_, i) => 500 + i),
      errors: [],
    });
  });

  // Invalid ScType bitmasks (0, const|var)
  await assert.rejects(
    () => client.createElements([{ el: 'node', type: 0 }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.createElements([{ el: 'node', type: SC_TYPE_NODE | SC_TYPE_CONST | SC_TYPE_VAR }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  // Mismatched el vs ScType
  await assert.rejects(
    () => client.createElements([{ el: 'node', type: ScType.ConstNodeLink }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.createElements([{ el: 'link', type: ScType.ConstNode, content: 'x', contentType: 'string' }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  // Forward ref (ref: 1 at index 0) and self ref (ref: 1 at index 1)
  await assert.rejects(
    () =>
      client.createElements([
        { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 1 }, trg: { type: 'addr', value: 10 } },
        { el: 'node', type: ScType.ConstNode },
      ]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () =>
      client.createElements([
        { el: 'node', type: ScType.ConstNode },
        { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 0 }, trg: { type: 'ref', value: 1 } },
      ]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );

  // None of the invalid batches should have been sent over the wire
  assert.equal(socket.sentFrames.length, 0);

  // Valid topological pair-on-pair batch succeeds
  const created = await client.createElements([
    { el: 'node', type: ScType.ConstNode },
    { el: 'node', type: ScType.ConstNodeClass },
    { el: 'node', type: ScType.ConstNodeRole },
    { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 1 }, trg: { type: 'ref', value: 0 } },
    { el: 'edge', type: ScType.ConstPermPosArc, src: { type: 'ref', value: 2 }, trg: { type: 'ref', value: 3 } },
  ]);
  assert.deepEqual(created, [500, 501, 502, 503, 504]);
  assert.equal(socket.sentFrames.length, 1);

  await transport.disconnect();
});

test('ScProtocolClient serializes concurrent events calls and accepts eventId === 0', async () => {
  assert.equal(isValidScEventId(0), true);
  assert.equal(isValidScEventId(42), true);
  assert.equal(isValidScEventId(-1), false);
  assert.equal(isValidScEventId(1.5), false);

  const pendingServerReplies: Array<() => void> = [];
  const wireOrder: string[] = [];

  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    const payload = frame.payload as { create?: unknown[]; delete?: number[] };
    const label = payload.create ? `create:${payload.create.length}` : `delete:${payload.delete!.join(',')}`;
    wireOrder.push(label);
    pendingServerReplies.push(() => {
      if (payload.create) {
        // First subscription gets eventId === 0!
        const baseId = wireOrder.length === 1 ? 0 : 10;
        ws.simulateJsonMessage({
          id: frame.id,
          status: 1,
          event: 0,
          payload: payload.create.map((_, i) => baseId + i),
          errors: [],
        });
      } else {
        ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [], errors: [] });
      }
    });
  });

  // Fire 3 event operations concurrently — only the 1st must be on the wire until it resolves!
  const p1 = client.createEvents([{ type: SC_EVENT_TYPE.AfterGenerateIncomingArc, addr: 100 }]);
  const p2 = client.createEvents([{ type: SC_EVENT_TYPE.BeforeChangeLinkContent, addr: 200 }]);
  const p3 = client.destroyEvents([0]);

  await flushMicrotasks();
  assert.deepEqual(wireOrder, ['create:1']);
  assert.equal(pendingServerReplies.length, 1);

  // Resolve op 1 -> op 2 is sent next
  pendingServerReplies.shift()!();
  assert.deepEqual(await p1, [0]);
  await flushMicrotasks();
  assert.deepEqual(wireOrder, ['create:1', 'create:1']);

  // Resolve op 2 -> op 3 is sent next
  pendingServerReplies.shift()!();
  assert.deepEqual(await p2, [10]);
  await flushMicrotasks();
  assert.deepEqual(wireOrder, ['create:1', 'create:1', 'delete:0']);

  // Resolve op 3
  pendingServerReplies.shift()!();
  assert.equal(await p3, true);

  // Verify live event forwarding for eventId === 0
  const events: ScWireEventFrame[] = [];
  const unsub = client.subscribeEvent((e) => events.push(e));
  socket.simulateJsonMessage({ id: 0, status: 1, event: 1, payload: [100, 101, 102], errors: [] });
  assert.deepEqual(events, [{ eventId: 0, subscribedAddr: 100, connectorAddr: 101, otherAddr: 102 }]);
  unsub();

  await transport.disconnect();
});

test('ScProtocolClient searchByTemplate and generateByTemplate handle status: 0 cleanly without crashing', async () => {
  let replyEmpty = true;

  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    if (replyEmpty) {
      // sc-server returns status: 0 with empty/null payload when no match or generation failed
      ws.simulateJsonMessage({ id: frame.id, status: 0, event: 0, payload: null, errors: [] });
      return;
    }
    if (frame.type === 'search_template') {
      ws.simulateJsonMessage({
        id: frame.id,
        status: 1,
        event: 0,
        payload: {
          aliases: { _src: 0, _arc: 1, _trg: 2 },
          addrs: [
            [10, 11, 12],
            [10, 13, 14],
          ],
        },
        errors: [],
      });
    } else {
      ws.simulateJsonMessage({
        id: frame.id,
        status: 1,
        event: 0,
        payload: { aliases: { _x: 0, _arc: 1, _y: 2 }, addrs: [20, 21, 22] },
        errors: [],
      });
    }
  });

  const afaTemplate = {
    kind: 'triples' as const,
    triples: [
      [
        { type: 'type' as const, value: ScType.Unknown, alias: '_src' },
        { type: 'addr' as const, value: 11, alias: '_arc' },
        { type: 'type' as const, value: ScType.Unknown, alias: '_trg' },
      ] as const,
    ],
  };

  assert.deepEqual(await client.searchByTemplate(afaTemplate), []);
  // Fixes ts-sc-client missing-return crash when generate_template returns status: 0!
  assert.equal(await client.generateByTemplate({ kind: 'scs', scs: '_x _-> _y;;' }), null);

  replyEmpty = false;
  const matches = await client.searchByTemplate(afaTemplate);
  assert.equal(matches.length, 2);
  assert.deepEqual(matches[0], { aliases: { _src: 0, _arc: 1, _trg: 2 }, addrs: [10, 11, 12] });

  const generated = await client.generateByTemplate({ kind: 'idtf', idtf: 'tpl_action' }, { _x: 20 });
  assert.deepEqual(generated, { aliases: { _x: 0, _arc: 1, _y: 2 }, addrs: [20, 21, 22] });

  await transport.disconnect();
});

test('KeynodeCache enforces read-only find vs explicit resolve, preserves exact keys, and detects server restarts', async () => {
  const serverDb = new Map<string, number>([
    ['nrel_main_idtf', 1001],
    ['nrel_system_identifier', 1002],
    ['action', 1003],
    ['nrel_foo.bar', 1004],
    ['Golenkov', 1005],
  ]);
  let nextAddr = 2000;
  const seenCommands: Array<{ command: string; idtf: string; elType?: number }> = [];

  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    const reqs = frame.payload as Array<{ command: string; idtf: string; elType?: number }>;
    const addrs = reqs.map((req) => {
      seenCommands.push(req);
      const existing = serverDb.get(req.idtf);
      if (existing !== undefined) return existing;
      if (req.command === 'resolve') {
        const created = nextAddr++;
        serverDb.set(req.idtf, created);
        return created;
      }
      return 0;
    });
    ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: addrs, errors: [] });
  });

  const cache = new KeynodeCache(client, { maxSize: 64 });

  // 1. findKeynodes is strictly read-only, deduplicates, preserves exact keys (dotted/uppercase/snake_case), and does NOT cache 0!
  const found = await cache.findKeynodes([
    'nrel_main_idtf',
    'nrel_main_idtf',
    'nrel_foo.bar',
    'Golenkov',
    'nonexistent_typo_idtf',
  ]);
  assert.equal(found.get('nrel_main_idtf'), 1001);
  assert.equal(found.get('nrel_foo.bar'), 1004);
  assert.equal(found.get('Golenkov'), 1005);
  assert.equal(found.get('nonexistent_typo_idtf'), 0);
  assert.ok(seenCommands.every((c) => c.command === 'find'));
  assert.equal(seenCommands.length, 4); // deduplicated
  assert.equal(serverDb.has('nonexistent_typo_idtf'), false); // NEVER mutated KB!
  assert.equal(cache.getCached('nonexistent_typo_idtf'), undefined);
  assert.equal(cache.getCached('nrel_main_idtf'), 1001);

  // 2. Second lookup hits cache for found entries and only queries uncached ones
  seenCommands.length = 0;
  const found2 = await cache.findKeynodes(['nrel_main_idtf', 'action']);
  assert.equal(found2.get('nrel_main_idtf'), 1001);
  assert.equal(found2.get('action'), 1003);
  assert.deepEqual(seenCommands, [{ command: 'find', idtf: 'action' }]);

  // 3. resolveKeynode uses WELL_KNOWN_KEYNODE_TYPES and rejects unknown without explicit type
  await assert.rejects(
    () => cache.resolveKeynode('custom_unlisted_node'),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  seenCommands.length = 0;
  const resolvedAddr = await cache.resolveKeynode('rrel_1');
  assert.equal(resolvedAddr, 2000);
  assert.deepEqual(seenCommands, [{ command: 'resolve', idtf: 'rrel_1', elType: ScType.ConstNodeRole.value }]);

  // 4. verifyServerIdentity returns true when unchanged, clears cache and returns false on server restart
  assert.equal(await cache.verifyServerIdentity(), true);
  assert.ok(cache.size >= 4);

  // Simulate sc-machine restart with new addresses
  serverDb.set('nrel_main_idtf', 9001);
  assert.equal(await cache.verifyServerIdentity(), false);
  assert.equal(cache.size, 0);

  // 5. Prefetch core keynodes stays strictly read-only
  seenCommands.length = 0;
  await cache.prefetchCoreKeynodes();
  assert.equal(seenCommands.length, CORE_SYSTEM_KEYNODE_IDTFS.length);
  assert.ok(seenCommands.every((c) => c.command === 'find'));

  await transport.disconnect();
});

test('WELL_KNOWN_KEYNODE_TYPES matches standards/keynodes.lock.json 100% (all 37 action/event + core keynodes)', () => {
  const lockPath = fileURLToPath(new URL('../standards/keynodes.lock.json', import.meta.url));
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    groups: Record<string, Record<string, keyof typeof ScType>>;
  };

  const expectedFromLock = new Map<string, number>();
  for (const groupName of ['ostisStandard', 'scMachineActionsAndEvents'] as const) {
    const group = lock.groups[groupName];
    assert.ok(group, `Missing lock group ${groupName}`);
    for (const [idtf, typeName] of Object.entries(group)) {
      const scType = ScType[typeName];
      assert.ok(scType instanceof ScType, `Unknown ScType.${String(typeName)} for ${idtf}`);
      expectedFromLock.set(idtf, scType.value);
    }
  }

  // Every single one of the 37 scMachineActionsAndEvents keynodes MUST be in WELL_KNOWN_KEYNODE_TYPES
  for (const [idtf, typeName] of Object.entries(lock.groups['scMachineActionsAndEvents']!)) {
    assert.equal(
      WELL_KNOWN_KEYNODE_TYPES[idtf],
      (ScType[typeName] as ScType).value,
      `Mismatch for scMachineActionsAndEvents keynode "${idtf}"`,
    );
  }

  // Every entry in WELL_KNOWN_KEYNODE_TYPES must match standards/keynodes.lock.json bit-for-bit
  for (const [idtf, bits] of Object.entries(WELL_KNOWN_KEYNODE_TYPES)) {
    assert.equal(
      bits,
      expectedFromLock.get(idtf),
      `WELL_KNOWN_KEYNODE_TYPES["${idtf}"] differs from standards/keynodes.lock.json`,
    );
  }
});

test('wireCodec and ScProtocolClient reject unsafe ints, NaN content queries, empty SCs templates, and handle unshifted/ambiguous batches', async () => {
  // Unshifted full-length payload with errors[].ref MUST index directly by i (not cursor++)
  const unshifted = realignShiftedBatchPayload(
    3,
    ['a', 'BAD_PLACEHOLDER', 'c'],
    [{ ref: 1, message: 'Failed item 1' }],
    true,
    (v) => v,
  );
  assert.deepEqual(unshifted, [
    { ok: true, value: 'a' },
    { ok: false, error: 'Failed item 1' },
    { ok: true, value: 'c' },
  ]);

  // Ambiguous extra payload items must fail safely instead of misaligning values to wrong addrs
  const ambiguous = realignShiftedBatchPayload(
    4,
    ['x', 'y', 'z'],
    [
      { ref: 1, message: 'err1' },
      { ref: 2, message: 'err2' },
    ],
    true,
    (v) => v,
  );
  assert.equal(ambiguous[0]!.ok, false);
  assert.equal(ambiguous[1]!.ok, false);
  assert.equal(ambiguous[2]!.ok, false);
  assert.equal(ambiguous[3]!.ok, false);

  let eventOpCount = 0;
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'events') {
      eventOpCount++;
      if (eventOpCount === 1) {
        ws.simulateJsonMessage({ id: frame.id, status: 0, event: 0, payload: null, errors: ['First op failed'] });
      } else {
        ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [0], errors: [] });
      }
    }
  });

  // 1e21 serializes as float "1e+21" in JSON -> must be rejected as non-safe integer for 'int' links!
  await assert.rejects(
    () => client.setLinkContents([{ addr: 10, type: 'int', data: 1e21 }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.createElements([{ el: 'link', type: ScType.ConstNodeLink, content: 1e21, contentType: 'int' }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );

  // Non-finite numeric search query and empty SCs template rejected before hitting wire
  await assert.rejects(
    () => client.searchLinksByContents([Number.NaN]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.searchByTemplate({ kind: 'scs', scs: '   ' }),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.generateByTemplate({ kind: 'idtf', idtf: 'tpl_1' }, { '': 10 }),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  assert.equal(socket.sentFrames.length, 0);

  // A failing event queue op must NOT wedge subsequent queued event ops
  const failedOp = client.createEvents([{ type: SC_EVENT_TYPE.AfterGenerateIncomingArc, addr: 10 }]);
  const nextOp = client.createEvents([{ type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 20 }]);
  await assert.rejects(
    () => failedOp,
    (e: unknown) => e instanceof ScServerError && e.code === 'RPC_ERROR',
  );
  assert.deepEqual(await nextOp, [0]);

  await transport.disconnect();
});

test('KeynodeCache guards against stale in-flight cache poisoning, NaN maxSize, LRU eviction, and conflicting duplicate resolve specs', async () => {
  // 1. Stale in-flight query resolving after clear() must NOT poison the cache
  let resolveStale!: (addrs: number[]) => void;
  const staleCache = new KeynodeCache({
    queryKeynodes: () =>
      new Promise<number[]>((resolve) => {
        resolveStale = resolve;
      }),
  });
  const pendingLookup = staleCache.findKeynodes(['nrel_main_idtf']);
  staleCache.clear();
  resolveStale([777]);
  const returned = await pendingLookup;
  assert.equal(returned.get('nrel_main_idtf'), 777);
  assert.equal(staleCache.getCached('nrel_main_idtf'), undefined);
  assert.equal(staleCache.size, 0);

  // 2. NaN maxSize falls back safely to 512 (insert 520 keys to prove eviction actually fires!); maxSize=2 enforces true LRU promotion
  const db = new Map<string, number>([
    ['a', 1],
    ['b', 2],
    ['c', 3],
    ['d', 4],
  ]);
  const nanCache = new KeynodeCache(
    { queryKeynodes: async (reqs) => reqs.map((_, i) => 10_000 + i) },
    {
      maxSize: Number.NaN,
    },
  );
  const keys520 = Array.from({ length: 520 }, (_, i) => `nan_key_${i}`);
  await nanCache.findKeynodes(keys520);
  assert.equal(nanCache.size, 512, 'NaN maxSize must fall back to 512 and evict oldest entries');
  assert.equal(nanCache.getCached('nan_key_0'), undefined);
  assert.equal(nanCache.getCached('nan_key_7'), undefined);
  assert.equal(nanCache.getCached('nan_key_8'), 10_008);
  assert.equal(nanCache.getCached('nan_key_519'), 10_519);

  const lruCache = new KeynodeCache(
    { queryKeynodes: async (reqs) => reqs.map((r) => db.get(r.idtf) ?? 0) },
    {
      maxSize: 2,
    },
  );
  await lruCache.findKeynodes(['a', 'b']);
  assert.equal(lruCache.getCached('a'), 1); // promotes 'a' over 'b'
  await lruCache.findKeynodes(['c']); // must evict 'b', keeping 'a' and 'c'
  assert.equal(lruCache.size, 2);
  assert.equal(lruCache.getCached('a'), 1);
  assert.equal(lruCache.getCached('b'), undefined);
  assert.equal(lruCache.getCached('c'), 3);

  // Batch larger than maxSize=1 still returns all results while keeping cache bounded to 1
  const tinyCache = new KeynodeCache(
    { queryKeynodes: async (reqs) => reqs.map((r) => db.get(r.idtf) ?? 0) },
    {
      maxSize: 1,
    },
  );
  const all = await tinyCache.findKeynodes(['a', 'b', 'c']);
  assert.equal(all.get('a'), 1);
  assert.equal(all.get('b'), 2);
  assert.equal(all.get('c'), 3);
  assert.equal(tinyCache.size, 1);

  // 3. Conflicting duplicate elType in resolveKeynodes throws VALIDATION_ERROR; identical duplicate deduplicates cleanly
  let callCount = 0;
  const resolveCache = new KeynodeCache({
    queryKeynodes: async (reqs) => {
      callCount++;
      return reqs.map((_, i) => 500 + i);
    },
  });
  await assert.rejects(
    () =>
      resolveCache.resolveKeynodes([
        { idtf: 'dup_node', elType: ScType.ConstNodeClass },
        { idtf: 'dup_node', elType: ScType.ConstNodeRole },
      ]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  assert.equal(callCount, 0);

  const deduped = await resolveCache.resolveKeynodes([
    { idtf: 'dup_node', elType: ScType.ConstNodeClass },
    { idtf: 'dup_node', elType: ScType.ConstNodeClass.value },
  ]);
  assert.equal(deduped.get('dup_node'), 500);
  assert.equal(callCount, 1);

  // Invalid ScType must still throw VALIDATION_ERROR even when keynode is already cached!
  await assert.rejects(
    () => resolveCache.resolveKeynodes([{ idtf: 'dup_node', elType: 0 }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
});

test('wireCodec & ScProtocolClient handle live sc-server@0.10.2 tuple errors, under-length ambiguity, and empty generate_template', async () => {
  // 1. Live sc-server@0.10.2 `content` error format: `[[ref, [msg1, ...]], ...]`
  const liveTupleErrors = normalizeWireErrors([
    [1, ['Not able to set content: float expected']],
    [3, ['Invalid int', 'Extra detail']],
  ]);
  assert.deepEqual(liveTupleErrors, [
    { ref: 1, message: 'Not able to set content: float expected' },
    { ref: 3, message: 'Invalid int' },
    { ref: 3, message: 'Extra detail' },
  ]);
  assert.deepEqual(normalizeWireErrors([2, 'Single tuple string']), [{ ref: 2, message: 'Single tuple string' }]);

  // 2. Under-length non-empty compact payload (missing ref!) must be flagged ambiguous rather than silently misaligned
  const underLength = realignShiftedBatchPayload(
    4,
    ['only_one_value'],
    [{ ref: 0, message: 'Failed 0' }],
    false,
    (v) => v,
  );
  assert.deepEqual(underLength[0], { ok: false, error: 'Failed 0' });
  assert.equal(underLength[1]!.ok, false);
  assert.equal(underLength[2]!.ok, false);
  assert.equal(underLength[3]!.ok, false);

  // 3. Live sc-server@0.10.2 setLinkContentsSettled with tuple errors + status: 0 + omitted indices 1 & 3
  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'content') {
      ws.simulateJsonMessage({
        id: frame.id,
        status: 0,
        event: 0,
        payload: [true, true],
        errors: [
          [1, ['Float expected']],
          [3, ['Not a link']],
        ],
      });
    } else if (frame.type === 'generate_template') {
      // Live sc-server@0.10.2 returns status: 1 with addrs: [] when template idtf does not exist!
      ws.simulateJsonMessage({
        id: frame.id,
        status: 1,
        event: 0,
        payload: { aliases: {}, addrs: [] },
        errors: [],
      });
    }
  });

  const outcomes = await client.setLinkContentsSettled([
    { addr: 10, type: 'string', data: 'a' },
    { addr: 20, type: 'float', data: 5 },
    { addr: 30, type: 'int', data: 9 },
    { addr: 40, type: 'string', data: 'd' },
  ]);
  assert.deepEqual(outcomes, [
    { ok: true, value: true },
    { ok: false, error: 'Float expected' },
    { ok: true, value: true },
    { ok: false, error: 'Not a link' },
  ]);

  // Empty generate_template addrs returns null instead of bogus empty match
  const missingTpl = await client.generateByTemplate({ kind: 'idtf', idtf: 'nonexistent_template_xyz' });
  assert.equal(missingTpl, null);

  await transport.disconnect();
});

test('Adversarial hardening: prototype-safe resolveKeynode, sc-node check on keynodes:resolve, negative ref, and unattributed batch errors', async () => {
  // 1. KeynodeCache.resolveKeynode must NOT hit Object.prototype properties (toString/constructor/hasOwnProperty)
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    const reqs = frame.payload as unknown[];
    ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: reqs.map((_, i) => 900 + i), errors: [] });
  });
  const cache = new KeynodeCache(client);

  for (const protoKey of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    await assert.rejects(
      () => cache.resolveKeynode(protoKey),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
      `Expected VALIDATION_ERROR for prototype key "${protoKey}"`,
    );
  }

  // 2. keynodes:resolve must reject connector ScTypes client-side (matches live sc-memory sc_memory.cpp:355)
  await assert.rejects(
    () => client.queryKeynodes([{ command: 'resolve', idtf: 'bad_conn', elType: ScType.ConstPermPosArc }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => cache.resolveKeynodes([{ idtf: 'bad_conn', elType: ScType.ConstCommonEdge }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  assert.equal(socket.sentFrames.length, 0);

  // Valid node & link types (isNode() === true) succeed
  const linkKeynodeAddr = await cache.resolveKeynode('custom_link_keynode', ScType.ConstNodeLink);
  assert.equal(linkKeynodeAddr, 900);

  // 3. Negative ref indices in wire errors must NOT become negative ScWireErrorItem.ref
  const negTuple = normalizeWireErrors([[-1, ['bad index']]]);
  assert.equal(negTuple.length, 1);
  assert.equal(negTuple[0]!.ref, undefined);
  const negObj = normalizeWireErrors({ ref: -2, message: 'bad ref' });
  assert.deepEqual(negObj, [{ message: 'bad ref' }]);

  // 4. realignShiftedBatchPayload must NEVER return ok:true when global errors or status=false lack ref attribution
  const globalErrOutcomes = realignShiftedBatchPayload(
    2,
    [true, true],
    [{ message: 'Fatal batch error' }],
    false,
    (v) => Boolean(v),
  );
  assert.deepEqual(globalErrOutcomes, [
    { ok: false, error: 'Fatal batch error' },
    { ok: false, error: 'Fatal batch error' },
  ]);

  const outOfRangeRefOutcomes = realignShiftedBatchPayload(
    2,
    [true, true],
    [{ ref: 99, message: 'Out of range ref' }],
    false,
    (v) => Boolean(v),
  );
  assert.deepEqual(outOfRangeRefOutcomes, [
    { ok: false, error: 'Out of range ref' },
    { ok: false, error: 'Out of range ref' },
  ]);

  const statusFalseNoErrOutcomes = realignShiftedBatchPayload(2, [true, true], [], false, (v) => Boolean(v));
  assert.equal(statusFalseNoErrOutcomes[0]!.ok, false);
  assert.equal(statusFalseNoErrOutcomes[1]!.ok, false);

  await transport.disconnect();
});

test('Regression C4 & C5: rejects uint32 ScAddr overflow (>= 2^32) and out-of-range int32/float32 numbers before hitting wire', async () => {
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    // Also test incoming response overflow check
    if (frame.type === 'create_elements') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [2 ** 32 + 5], errors: [] });
    }
  });

  // C4: ScAddr >= 2^32 (and 1e25) MUST be rejected before hitting wire
  for (const badAddr of [2 ** 32, 2 ** 32 + 123, 1e25]) {
    await assert.rejects(
      () => client.checkElements([badAddr]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.deleteElements([badAddr]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.getLinkContents([badAddr]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.setLinkContents([{ addr: badAddr, type: 'string', data: 'x' }]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () =>
        client.createElements([
          {
            el: 'edge',
            type: ScType.ConstPermPosArc,
            src: { type: 'addr', value: badAddr },
            trg: { type: 'addr', value: 1 },
          },
        ]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.createEvents([{ type: SC_EVENT_TYPE.BeforeEraseElement, addr: badAddr }]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.searchByTemplate({ kind: 'addr', addr: badAddr }),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
  }

  // C5: int32 overflow and float32 overflow/underflow rejected before hitting wire
  for (const badInt of [2_147_483_648, -2_147_483_649, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      () => client.setLinkContents([{ addr: 10, type: 'int', data: badInt }]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.createElements([{ el: 'link', type: ScType.ConstNodeLink, content: badInt, contentType: 'int' }]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.searchLinksByContents([badInt]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
  }
  for (const badFloat of [3.5e38, -3.5e38, 1e308, 1e-50, -1e-50]) {
    assert.throws(
      () => formatJsonFloatLiteral(badFloat),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.setLinkContents([{ addr: 10, type: 'float', data: badFloat }]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () => client.searchLinksByContents([badFloat]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
  }
  assert.equal(socket.sentFrames.length, 0);

  // Incoming response ScAddr >= 2^32 rejected as PROTOCOL_ERROR
  await assert.rejects(
    () => client.createElements([{ el: 'node', type: ScType.ConstNode }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'PROTOCOL_ERROR',
  );

  await transport.disconnect();
});

test('Regression C6: createEvents rolls back on partial failure (0 leaked subscriptions) and createEventsSettled reports per-item outcomes', async () => {
  const liveAddrs = new Set([100, 300]);
  const activeSubs = new Map<number, number>();
  let nextEventId = 0;

  // Simulate exact live sc-server@0.10.2 non-atomic events.create behavior!
  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    const payload = frame.payload as { create?: Array<{ type: string; addr: number }>; delete?: number[] };
    if (payload.create) {
      const created: number[] = [];
      for (const spec of payload.create) {
        if (!liveAddrs.has(spec.addr)) {
          // Server already leaked prior items in this batch and returns error without IDs!
          ws.simulateJsonMessage({
            id: frame.id,
            status: 0,
            event: 0,
            payload: null,
            errors: 'InvalidParams: sc_agent_context.cpp:174',
          });
          return;
        }
        const id = nextEventId++;
        activeSubs.set(id, spec.addr);
        created.push(id);
      }
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: created, errors: [] });
    } else if (payload.delete) {
      for (const id of payload.delete) activeSubs.delete(id);
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: payload.delete, errors: [] });
    }
  });

  // Batch with [valid, deleted] must reject AND leave ZERO leaked server subscriptions!
  await assert.rejects(
    () =>
      client.createEvents([
        { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 100 },
        { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 999 },
      ]),
    (e: unknown) => e instanceof ScServerError && e.code === 'RPC_ERROR',
  );
  assert.equal(activeSubs.size, 0, 'Partial createEvents failure must NOT leak server subscriptions');

  // Settled variant returns per-item outcomes and keeps valid subscriptions cleanly
  const settled = await client.createEventsSettled([
    { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 100 },
    { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 999 },
    { type: SC_EVENT_TYPE.BeforeEraseElement, addr: 300 },
  ]);
  assert.equal(settled[0]!.ok, true);
  assert.equal(settled[1]!.ok, false);
  assert.equal(settled[2]!.ok, true);
  assert.equal(activeSubs.size, 2);
  if (settled[0]!.ok && settled[2]!.ok) {
    await client.destroyEvents([settled[0]!.value, settled[2]!.value]);
  }
  assert.equal(activeSubs.size, 0);

  await transport.disconnect();
});

test('Regression C7 & C8: bisection recovery for getLinkContentsSettled, setLinkContentsSettled (with prefix mutation), and checkElements on live 0.10.2 errors', async () => {
  const links = new Map<number, { type: 'string' | 'int'; value: string | number }>([
    [10, { type: 'string', value: 'orig10' }],
    [30, { type: 'int', value: 30 }],
  ]);
  const plainNodes = new Set([20]);

  // Simulate exact live sc-server@0.10.2 behavior (no `ref` on non-link/deleted; prefix mutation on set; InvalidParams on deleted check_elements)
  const { client, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'check_elements') {
      const addrs = frame.payload as number[];
      const out: number[] = [];
      for (const a of addrs) {
        if (a === 0) out.push(0);
        else if (links.has(a)) out.push(ScType.ConstNodeLink.value);
        else if (plainNodes.has(a)) out.push(ScType.ConstNode.value);
        else {
          ws.simulateJsonMessage({
            id: frame.id,
            status: 0,
            event: 0,
            payload: null,
            errors:
              'InvalidParams: Specified sc-element sc-address is invalid to get sc-type.\nFile: sc_memory.cpp\nLine:477',
          });
          return;
        }
      }
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: out, errors: [] });
      return;
    }

    const reqs = frame.payload as Array<{ command: string; addr: number; type?: string; data?: string | number }>;
    if (reqs[0]!.command === 'get') {
      const out: Array<{ type: string; value: string | number }> = [];
      for (const r of reqs) {
        const l = links.get(r.addr);
        if (l === undefined) {
          ws.simulateJsonMessage({
            id: frame.id,
            status: 0,
            event: 0,
            payload: null,
            errors: 'InvalidParams: sc_memory.cpp:706',
          });
          return;
        }
        out.push(l);
      }
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: out, errors: [] });
      return;
    }

    if (reqs[0]!.command === 'set') {
      const out: number[] = [];
      for (const r of reqs) {
        const l = links.get(r.addr);
        if (l === undefined) {
          ws.simulateJsonMessage({
            id: frame.id,
            status: 0,
            event: 0,
            payload: null,
            errors: 'InvalidParams: sc_memory.cpp:666',
          });
          return;
        }
        // Physically mutates prefix before hitting plainNode!
        l.value = r.data!;
        out.push(1);
      }
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: out, errors: [] });
    }
  });

  // C8: checkElements([link, deleted, node, 0]) recovers live types & Unknown for deleted without crashing batch
  const checked = await client.checkElements([10, 999, 20, 0]);
  assert.deepEqual(
    checked.map((t) => t.value),
    [ScType.ConstNodeLink.value, ScType.Unknown.value, ScType.ConstNode.value, ScType.Unknown.value],
  );

  // C7 (get): valid links [10, 30] survive plainNode [20] and deleted [999]
  const getSettled = await client.getLinkContentsSettled([10, 20, 30, 999]);
  assert.deepEqual(getSettled[0], { ok: true, value: { type: 'string', value: 'orig10' } });
  assert.equal(getSettled[1]!.ok, false);
  assert.deepEqual(getSettled[2], { ok: true, value: { type: 'int', value: 30 } });
  assert.equal(getSettled[3]!.ok, false);

  // C7 (set): mutated prefix [10] AND suffix [30] accurately report ok: true while plainNode [20] reports ok: false
  const setSettled = await client.setLinkContentsSettled([
    { addr: 10, type: 'string', data: 'MUTATED' },
    { addr: 20, type: 'string', data: 'bad' },
    { addr: 30, type: 'int', data: 77 },
  ]);
  assert.deepEqual(setSettled[0], { ok: true, value: true });
  assert.equal(setSettled[1]!.ok, false);
  assert.deepEqual(setSettled[2], { ok: true, value: true });
  assert.equal(links.get(10)!.value, 'MUTATED');
  assert.equal(links.get(30)!.value, 77);

  await transport.disconnect();

  // C7 guard: corrupted payload with status=true & 0 errors must NOT trigger wasteful multi-RPC bisection
  let corruptedCalls = 0;
  const corruptHarness = await createConnectedProtocol((frame, ws) => {
    corruptedCalls++;
    ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: 'corrupted', errors: [] });
  });
  const corruptOut = await corruptHarness.client.setLinkContentsSettled([
    { addr: 10, type: 'string', data: 'a' },
    { addr: 20, type: 'string', data: 'b' },
    { addr: 30, type: 'string', data: 'c' },
    { addr: 40, type: 'string', data: 'd' },
  ]);
  assert.equal(corruptedCalls, 1, 'Corrupted status=true payload must fail in 1 RPC without bisecting');
  assert.ok(corruptOut.every((o) => !o.ok));
  await corruptHarness.transport.disconnect();
});

test('Regression C9, M6 & O1: KeynodeCache session marker restart detection, no user-node false positive, invalidate race, and thundering herd coalescing', async () => {
  // C9a: Real restart where built-in KB keynodes keep IDENTICAL addrs [65678, 65538, 65690], while RAM marker vanishes!
  let markerAlive = true;
  let nextCreatedAddr = 50000;
  const builtinDb = new Map<string, number>([
    ['nrel_main_idtf', 65678],
    ['nrel_system_identifier', 65538],
    ['action', 65690],
    ['temp_user_node', 70001],
  ]);

  const port = {
    queryKeynodes: async (reqs: readonly { idtf: string }[]) => reqs.map((r) => builtinDb.get(r.idtf) ?? 0),
    createElements: async () => [++nextCreatedAddr],
    checkElements: async (addrs: readonly number[]) =>
      addrs.map((a) => (a === nextCreatedAddr && markerAlive ? ScType.ConstNode : ScType.Unknown)),
    deleteElements: async () => {
      markerAlive = false;
      return true;
    },
  };

  const cache = new KeynodeCache(port);
  await cache.findKeynodes(['nrel_main_idtf', 'nrel_system_identifier', 'action']);
  const markerAddr = await cache.establishSessionMarker();
  assert.ok(markerAddr > 0);
  assert.equal(await cache.verifyServerIdentity(), true);

  // Simulate docker restart: built-in KB addrs unchanged, RAM marker gone!
  markerAlive = false;
  assert.equal(await cache.verifyServerIdentity(), false, 'Must detect restart when RAM session marker vanishes');
  assert.equal(cache.size, 0);

  // C9a2: Slot reuse after restart (same ScAddr allocated to another element/nonce!) MUST still detect restart!
  {
    let slotType = ScType.ConstNodeLink;
    let slotNonce = '';
    const deletedMarkers: number[] = [];
    const noncePort = {
      queryKeynodes: async (reqs: readonly { idtf: string }[]) => reqs.map((r) => builtinDb.get(r.idtf) ?? 0),
      createElements: async (items: readonly { readonly el: string; readonly content?: string | number }[]) => {
        slotNonce = String(items[0]?.content ?? '');
        return [65900];
      },
      checkElements: async () => [slotType],
      getLinkContents: async () => [{ type: 'string' as const, value: slotNonce }],
      deleteElements: async (addrs: readonly number[]) => {
        deletedMarkers.push(...addrs);
        return true;
      },
    };
    const nonceCache = new KeynodeCache(noncePort);
    await nonceCache.findKeynodes(['nrel_main_idtf']);
    await nonceCache.establishSessionMarker();
    assert.equal(await nonceCache.verifyServerIdentity(), true);

    // Another client reuses exact same ScAddr with a different nonce after docker restart -> MUST return false!
    slotNonce = 'ostis-session-marker:different-client-after-restart';
    assert.equal(
      await nonceCache.verifyServerIdentity(),
      false,
      'Must detect restart when marker ScAddr is reused with a different nonce',
    );
    assert.equal(nonceCache.size, 0);

    // Non-link element (e.g. ConstPermPosArc) at same addr also triggers restart detection!
    await nonceCache.establishSessionMarker();
    slotType = ScType.ConstPermPosArc;
    assert.equal(await nonceCache.verifyServerIdentity(), false);

    // Transient TRANSPORT_TIMEOUT / TRANSPORT_CLOSED, PROTOCOL_ERROR, and unexpected runtime errors on
    // getLinkContents MUST propagate and NOT clear cache or marker; only RPC_ERROR (deleted/non-link marker)
    // MUST return false and clear cache.
    {
      let linkReadMode: 'ok' | 'timeout' | 'closed' | 'protocol_error' | 'runtime_error' | 'rpc_error' = 'ok';
      let persistedNonce = '';
      const transientPort = {
        queryKeynodes: async (reqs: readonly { idtf: string }[]) => reqs.map((r) => builtinDb.get(r.idtf) ?? 0),
        createElements: async (items: readonly { readonly el: string; readonly content?: string | number }[]) => {
          persistedNonce = String(items[0]?.content ?? '');
          return [65901];
        },
        checkElements: async () => [ScType.ConstNodeLink],
        getLinkContents: async () => {
          if (linkReadMode === 'timeout') {
            throw new ScServerError('TRANSPORT_TIMEOUT', 'Simulated getLinkContents timeout', { action: 'content' });
          }
          if (linkReadMode === 'closed') {
            throw new ScServerError('TRANSPORT_CLOSED', 'Simulated getLinkContents disconnect', { action: 'content' });
          }
          if (linkReadMode === 'protocol_error') {
            throw new ScServerError('PROTOCOL_ERROR', 'Simulated malformed content[get] payload', {
              action: 'content',
            });
          }
          if (linkReadMode === 'runtime_error') {
            throw new TypeError('Simulated unexpected port failure');
          }
          if (linkReadMode === 'rpc_error') {
            throw new ScServerError('RPC_ERROR', 'Simulated marker deleted between check and get', {
              action: 'content',
            });
          }
          return [{ type: 'string' as const, value: persistedNonce }];
        },
        deleteElements: async () => true,
      };
      const transientCache = new KeynodeCache(transientPort);
      await transientCache.findKeynodes(['nrel_main_idtf', 'action']);
      await transientCache.establishSessionMarker();
      assert.equal(transientCache.size, 2);

      linkReadMode = 'timeout';
      await assert.rejects(
        () => transientCache.verifyServerIdentity(),
        (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_TIMEOUT',
      );
      assert.equal(transientCache.size, 2, 'TRANSPORT_TIMEOUT must NOT clear keynode cache');
      assert.equal(transientCache.getCached('nrel_main_idtf'), 65678);

      linkReadMode = 'closed';
      await assert.rejects(
        () => transientCache.verifyServerIdentity(),
        (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
      );
      assert.equal(transientCache.size, 2, 'TRANSPORT_CLOSED must NOT clear keynode cache');
      assert.equal(transientCache.getCached('action'), 65690);

      linkReadMode = 'protocol_error';
      await assert.rejects(
        () => transientCache.verifyServerIdentity(),
        (e: unknown) => e instanceof ScServerError && e.code === 'PROTOCOL_ERROR',
      );
      assert.equal(transientCache.size, 2, 'PROTOCOL_ERROR must NOT clear keynode cache');

      linkReadMode = 'runtime_error';
      await assert.rejects(() => transientCache.verifyServerIdentity(), TypeError);
      assert.equal(transientCache.size, 2, 'Unexpected runtime error must NOT clear keynode cache');

      // Recovery proves sessionMarker itself remained intact after transient/non-RPC errors
      linkReadMode = 'ok';
      assert.equal(await transientCache.verifyServerIdentity(), true);
      assert.equal(transientCache.size, 2);

      // RPC_ERROR on marker link read means marker vanished/became non-link -> clear cache and return false
      linkReadMode = 'rpc_error';
      assert.equal(await transientCache.verifyServerIdentity(), false);
      assert.equal(transientCache.size, 0);
    }

    // Replacing the session marker while verifyServerIdentity() is in flight must NOT wipe the cache or new marker!
    {
      let nextAddr = 66000;
      const liveMarkers = new Map<number, string>();
      let releaseFirstGet!: () => void;
      let blockFirstGet = true;
      const racePort = {
        queryKeynodes: async (reqs: readonly { idtf: string }[]) => reqs.map((r) => builtinDb.get(r.idtf) ?? 0),
        createElements: async (items: readonly { readonly el: string; readonly content?: string | number }[]) => {
          const addr = ++nextAddr;
          liveMarkers.set(addr, String(items[0]?.content ?? ''));
          return [addr];
        },
        checkElements: async (addrs: readonly number[]) =>
          addrs.map((a) => (liveMarkers.has(a) ? ScType.ConstNodeLink : ScType.Unknown)),
        getLinkContents: async (addrs: readonly number[]) => {
          if (blockFirstGet) {
            blockFirstGet = false;
            await new Promise<void>((r) => (releaseFirstGet = r));
          }
          const value = liveMarkers.get(addrs[0]!);
          if (value === undefined) {
            throw new ScServerError('RPC_ERROR', 'Marker deleted by replacement', { action: 'content' });
          }
          return [{ type: 'string' as const, value }];
        },
        deleteElements: async (addrs: readonly number[]) => {
          for (const a of addrs) liveMarkers.delete(a);
          return true;
        },
      };
      const raceCache = new KeynodeCache(racePort);
      await raceCache.findKeynodes(['nrel_main_idtf', 'action']);
      const marker1 = await raceCache.establishSessionMarker();
      const verifyPromise = raceCache.verifyServerIdentity();
      // Replace marker1 with marker2 while verifyPromise is paused inside getLinkContents(marker1)
      const marker2 = await raceCache.establishSessionMarker();
      assert.notEqual(marker2, marker1);
      assert.equal(liveMarkers.has(marker1), false);
      releaseFirstGet();
      assert.equal(await verifyPromise, true);
      assert.equal(raceCache.size, 2, 'Stale marker check must NOT clear cache after marker replacement');
      // Subsequent verification still checks marker2 (and detects if marker2 is deleted!)
      assert.equal(await raceCache.verifyServerIdentity(), true);
      liveMarkers.delete(marker2);
      assert.equal(await raceCache.verifyServerIdentity(), false);
      assert.equal(raceCache.size, 0);
    }

    // In-flight establishSessionMarker() racing with clear() must NOT install stale marker and must clean it up!
    let finishCreate!: (addrs: number[]) => void;
    const raceDeleted: number[] = [];
    const markerRaceCache = new KeynodeCache({
      queryKeynodes: async () => [65678],
      createElements: () => new Promise<number[]>((r) => (finishCreate = r)),
      checkElements: async () => [ScType.Unknown],
      deleteElements: async (addrs) => {
        raceDeleted.push(...addrs);
        return true;
      },
    });
    const pMarker = markerRaceCache.establishSessionMarker();
    markerRaceCache.clear();
    finishCreate([88888]);
    await pMarker;
    assert.deepEqual(raceDeleted, [88888]);
    assert.equal(await markerRaceCache.verifyServerIdentity(), true);
  }

  // C9b: Cache containing ONLY user nodes must NOT false-positive when a user node is deleted without restart!
  const userOnlyCache = new KeynodeCache(port);
  await userOnlyCache.findKeynodes(['temp_user_node']);
  builtinDb.delete('temp_user_node');
  assert.equal(
    await userOnlyCache.verifyServerIdentity(),
    true,
    'Deleting a non-anchor user node must NOT trigger false server restart',
  );
  assert.equal(userOnlyCache.size, 1);

  // M6: invalidate(idtf) during in-flight findKeynode must NOT poison cache with stale ScAddr
  let resolveInFlight!: (addrs: number[]) => void;
  const raceCache = new KeynodeCache({
    queryKeynodes: () =>
      new Promise<number[]>((resolve) => {
        resolveInFlight = resolve;
      }),
  });
  const pendingFind = raceCache.findKeynode('x_node');
  raceCache.invalidate('x_node');
  resolveInFlight([444]);
  assert.equal(await pendingFind, 444);
  assert.equal(raceCache.getCached('x_node'), undefined, 'Invalidated in-flight lookup must not poison cache');

  // O1: Thundering herd — 100 concurrent findKeynode calls send ONLY 1 RPC!
  let rpcCalls = 0;
  let releaseHerd!: (addrs: number[]) => void;
  const herdCache = new KeynodeCache({
    queryKeynodes: (reqs) => {
      rpcCalls++;
      return new Promise<number[]>((resolve) => {
        releaseHerd = () => resolve(reqs.map((_, i) => 900 + i));
      });
    },
  });
  const herdPromises = Array.from({ length: 100 }, () => herdCache.findKeynode('nrel_main_idtf'));
  assert.equal(rpcCalls, 1, '100 concurrent findKeynode calls must coalesce into 1 RPC');
  releaseHerd([900]);
  const herdResults = await Promise.all(herdPromises);
  assert.ok(herdResults.every((a) => a === 900));

  // Pre-validation failure in findKeynodes(['cold_key', '']) must NOT orphan 'cold_key' in inFlightFinds!
  let coldCalls = 0;
  const cleanCache = new KeynodeCache({
    queryKeynodes: async (reqs) => {
      coldCalls++;
      return reqs.map(() => 1234);
    },
  });
  await assert.rejects(
    () => cleanCache.findKeynodes(['cold_key', '']),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  assert.equal(coldCalls, 0);
  assert.equal(await cleanCache.findKeynode('cold_key'), 1234);
  assert.equal(coldCalls, 1);

  // O1 + resolveKeynodes: resolving a keynode must clear any stale in-flight find even after LRU eviction
  let resolveSlowFind!: (addrs: number[]) => void;
  let findCallCount = 0;
  const resolveVsFindCache = new KeynodeCache(
    {
      queryKeynodes: (reqs) => {
        if (reqs[0]!.command === 'find') {
          findCallCount++;
          if (findCallCount === 1) {
            return new Promise<number[]>((r) => (resolveSlowFind = r));
          }
          return Promise.resolve([500]);
        }
        return Promise.resolve(reqs.map((r) => (r.idtf === 'x' ? 500 : 600)));
      },
    },
    { maxSize: 1 },
  );
  const pSlowFind = resolveVsFindCache.findKeynode('x');
  await resolveVsFindCache.resolveKeynode('x', ScType.ConstNode);
  await resolveVsFindCache.resolveKeynode('y', ScType.ConstNode); // evicts 'x' from maxSize=1 LRU
  const pFreshFind = resolveVsFindCache.findKeynode('x');
  resolveSlowFind([0]);
  assert.equal(await pSlowFind, null);
  assert.equal(await pFreshFind, 500);
});

test('Regression C11, M8 & M13: rejects SC_TYPE_CONST / Unknown in templates, invalid keynode idtfs, and empty substrings', async () => {
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'keynodes') {
      const reqs = frame.payload as Array<{ idtf: string }>;
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: reqs.map(() => 1001), errors: [] });
    }
  });

  // C11: SC_TYPE_CONST forbidden in search_template and generate_template; ScType.Unknown forbidden in generate_template
  await assert.rejects(
    () =>
      client.searchByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'addr', value: 10 },
            { type: 'type', value: ScType.ConstPermPosArc },
            { type: 'type', value: ScType.Unknown },
          ],
        ],
      }),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () =>
      client.generateByTemplate({
        kind: 'triples',
        triples: [
          [
            { type: 'addr', value: 10 },
            { type: 'type', value: ScType.VarPermPosArc },
            { type: 'type', value: ScType.Unknown },
          ],
        ],
      }),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );

  // M8: queryKeynodes rejects empty / whitespace / Cyrillic before hitting wire
  for (const bad of ['', '   ', 'привет_мир']) {
    await assert.rejects(
      () => client.queryKeynodes([{ command: 'find', idtf: bad }]),
      (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
    );
  }

  // M13: empty substring queries rejected before hitting wire
  await assert.rejects(
    () => client.searchLinksByContentSubstrings(['']),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => client.searchLinkContentsByContentSubstrings(['ok', '']),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  assert.equal(socket.sentFrames.length, 0);

  // M8 in KeynodeCache.findKeynodes: invalid non-empty idtfs return 0 without failing valid keys in the same batch!
  const cache = new KeynodeCache(client);
  const mixed = await cache.findKeynodes(['nrel_main_idtf', 'привет_мир', '   ']);
  assert.equal(mixed.get('nrel_main_idtf'), 1001);
  assert.equal(mixed.get('привет_мир'), 0);
  assert.equal(mixed.get('   '), 0);
  assert.equal(socket.sentFrames.length, 1);

  await transport.disconnect();
});

test('Non-empty unit coverage for createElementsByScs, deleteElements, searchLinksByContents, substring searches, and MockScMemory raw wire parity (M18)', async () => {
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'create_elements_by_scs') {
      const items = frame.payload as Array<{ scs: string; output_structure: number }>;
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: items.map(() => 1), errors: [] });
    } else if (frame.type === 'delete_elements') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [1], errors: [] });
    } else if (frame.type === 'content') {
      const items = frame.payload as Array<{ command: string; data: unknown }>;
      if (items[0]!.command === 'find') {
        ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [[101, 102], [201]], errors: [] });
      } else if (items[0]!.command === 'find_links_by_substr') {
        ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: [[301], [302, 303]], errors: [] });
      } else if (items[0]!.command === 'find_strings_by_substr') {
        ws.simulateJsonMessage({
          id: frame.id,
          status: 1,
          event: 0,
          payload: [['OSTIS-система'], ['База знаний']],
          errors: [],
        });
      }
    }
  });

  // 1. createElementsByScs (plain string + explicit outputStructure)
  const scsFlags = await client.createElementsByScs(['a -> b;;', { scs: 'b -> c;;', outputStructure: 500 }]);
  assert.deepEqual(scsFlags, [true, true]);
  assert.deepEqual(socket.sentFrames[0]!.payload, [
    { scs: 'a -> b;;', output_structure: 0 },
    { scs: 'b -> c;;', output_structure: 500 },
  ]);

  // 2. deleteElements (non-empty)
  assert.equal(await client.deleteElements([10, 20, 30]), true);
  assert.deepEqual(socket.sentFrames[1]!.payload, [10, 20, 30]);

  // 3. searchLinksByContents (non-empty string + valid int32 + valid scientific float32 like 1e30)
  assert.deepEqual(await client.searchLinksByContents(['OSTIS', 42]), [[101, 102], [201]]);
  assert.deepEqual(await client.searchLinksByContents(['OSTIS', 1e30]), [[101, 102], [201]]);

  // 4. searchLinksByContentSubstrings (non-empty)
  assert.deepEqual(await client.searchLinksByContentSubstrings(['OSTIS', 'БЗ']), [[301], [302, 303]]);

  // 5. searchLinkContentsByContentSubstrings (non-empty)
  assert.deepEqual(await client.searchLinkContentsByContentSubstrings(['OSTIS', 'знаний']), [
    ['OSTIS-система'],
    ['База знаний'],
  ]);

  await transport.disconnect();

  // 6. M18: MockScMemory raw wire simulator reproduces live 0.10.2 C7/C8/M8 quirks and ScProtocolClient recovers cleanly!
  const mem = new MockScMemory();
  const link1 = mem.seedLink(ScType.ConstNodeLink, 'hello', 'string');
  const plainNode = mem.seedNode(ScType.ConstNode);
  const link2 = mem.seedLink(ScType.ConstNodeLink, 7, 'int');

  // Direct MockScMemory rejects invalid Cyrillic keynode & empty substring (M8, M13, M18)
  await assert.rejects(
    () => mem.queryKeynodes([{ command: 'find', idtf: 'привет_мир' }]),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    () => mem.searchLinksByContentSubstrings(['']),
    (e: unknown) => e instanceof ScServerError && e.code === 'VALIDATION_ERROR',
  );

  // ScProtocolClient over MockScMemory.handleWireFrame recovers from raw InvalidParams & unattributed content crashes!
  const rawHarness = await createConnectedProtocol((frame, ws) => {
    mem.handleWireFrame(frame, ws);
  });
  const checked = await rawHarness.client.checkElements([link1, 999999, plainNode]);
  assert.deepEqual(
    checked.map((t) => t.value),
    [ScType.ConstNodeLink.value, ScType.Unknown.value, ScType.ConstNode.value],
  );
  const got = await rawHarness.client.getLinkContentsSettled([link1, plainNode, link2]);
  assert.deepEqual(got[0], { ok: true, value: { type: 'string', value: 'hello' } });
  assert.equal(got[1]!.ok, false);
  assert.deepEqual(got[2], { ok: true, value: { type: 'int', value: 7 } });
  const set = await rawHarness.client.setLinkContentsSettled([
    { addr: link1, type: 'string', data: 'updated' },
    { addr: plainNode, type: 'string', data: 'nope' },
    { addr: link2, type: 'int', data: 9 },
  ]);
  assert.deepEqual(set[0], { ok: true, value: true });
  assert.equal(set[1]!.ok, false);
  assert.deepEqual(set[2], { ok: true, value: true });

  // M18: MockScMemory.handleWireFrame also simulates non-atomic events.create and C6 rollback leaves 0 activeEvents
  await assert.rejects(
    () =>
      rawHarness.client.createEvents([
        { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: plainNode },
        { type: SC_EVENT_TYPE.AfterGenerateOutgoingArc, addr: 999999 },
      ]),
    (e: unknown) => e instanceof ScServerError && e.code === 'RPC_ERROR',
  );
  assert.equal(mem.activeEvents.size, 0);
  await rawHarness.transport.disconnect();
});

test('Regression M11: searchByTemplate rejects non-empty params for triples/scs templates while allowing addr/idtf and generateByTemplate', async () => {
  const { client, socket, transport } = await createConnectedProtocol((frame, ws) => {
    if (frame.type === 'search_template') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: { aliases: {}, addrs: [] }, errors: [] });
    } else if (frame.type === 'generate_template') {
      ws.simulateJsonMessage({ id: frame.id, status: 1, event: 0, payload: { aliases: {}, addrs: [] }, errors: [] });
    }
  });

  await assert.rejects(
    () => client.searchByTemplate({ kind: 'scs', scs: 'a -> _b;;' }, { _b: 10 }),
    (e: unknown) =>
      e instanceof ScServerError && e.code === 'VALIDATION_ERROR' && /does not support params/.test(e.message),
  );
  await assert.rejects(
    () =>
      client.searchByTemplate(
        {
          kind: 'triples',
          triples: [
            [
              { type: 'addr', value: 10 },
              { type: 'type', value: ScType.VarPermPosArc },
              { type: 'type', value: ScType.VarNode, alias: '_b' },
            ],
          ],
        },
        { _b: 10 },
      ),
    (e: unknown) =>
      e instanceof ScServerError && e.code === 'VALIDATION_ERROR' && /does not support params/.test(e.message),
  );
  assert.equal(socket.sentFrames.length, 0, 'Rejected search_template calls must send 0 RPC frames');

  // Allowed combinations: empty params on scs/triples, params on addr/idtf, and params on generateByTemplate
  await client.searchByTemplate({ kind: 'scs', scs: 'a -> _b;;' }, {});
  await client.searchByTemplate({ kind: 'addr', addr: 55 }, { _b: 10 });
  await client.searchByTemplate({ kind: 'idtf', idtf: 'tpl_1' }, { _b: 'node_1' });
  await client.generateByTemplate({ kind: 'scs', scs: 'a -> _b;;' }, { _b: 10 });
  await client.generateByTemplate(
    {
      kind: 'triples',
      triples: [
        [
          { type: 'addr', value: 10 },
          { type: 'type', value: ScType.VarPermPosArc },
          { type: 'type', value: ScType.VarNode, alias: '_b' },
        ],
      ],
    },
    { _b: 10 },
  );
  assert.equal(socket.sentFrames.length, 5);

  await transport.disconnect();
});
