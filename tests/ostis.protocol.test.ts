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
      // Simulate sc-server omitting index 1 & 3 from responsePayload!
      ws.simulateJsonMessage({
        id: frame.id,
        status: 1,
        event: 0,
        payload: [
          { value: 'first', type: 'string' },
          { value: 42, type: 'int' },
        ],
        errors: [
          { ref: 1, message: 'Not a link' },
          { ref: 3, message: 'Deleted' },
        ],
      });
    } else {
      ws.simulateJsonMessage({
        id: frame.id,
        status: 1,
        event: 0,
        payload: [1, 1],
        errors: [{ ref: 1, message: 'Float expected' }],
      });
    }
  });

  // Settled get realigns all 4 positions accurately
  const getOutcomes = await client.getLinkContentsSettled([10, 20, 30, 40]);
  assert.deepEqual(getOutcomes, [
    { ok: true, value: { type: 'string', value: 'first' } },
    { ok: false, error: 'Not a link' },
    { ok: true, value: { type: 'int', value: 42 } },
    { ok: false, error: 'Deleted' },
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

  // 2. NaN maxSize falls back safely instead of disabling eviction; maxSize=2 enforces true LRU promotion
  const db = new Map<string, number>([
    ['a', 1],
    ['b', 2],
    ['c', 3],
    ['d', 4],
  ]);
  const nanCache = new KeynodeCache(
    { queryKeynodes: async (reqs) => reqs.map((r) => db.get(r.idtf) ?? 0) },
    {
      maxSize: Number.NaN,
    },
  );
  await nanCache.findKeynodes(['a', 'b']);
  assert.equal(nanCache.size, 2);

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
