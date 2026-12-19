/*
 * Unit tests for `WsTransport` and `transportHelpers`:
 * connection FSM, `OnOpen`/`OnMessage` silent-drop handshake retry, per-request timeouts,
 * close reject, exponential backoff + jitter reconnect, `0|1` boolean coercion, `eventId === 0`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScConnectionStatus } from '../src/core/ostisBoundary.ts';
import {
  computeBackoffDelayMs,
  createDefaultScheduler,
  parseIncomingWireFrame,
} from '../src/ostis/transportHelpers.ts';
import { ScServerError, WS_READY_STATE, type ScWireEventFrame } from '../src/ostis/types.ts';
import { WsTransport } from '../src/ostis/wsTransport.ts';
import { FakeScheduler, flushMicrotasks, MockWebSocket, replyHandshakeProbe } from './helpers/mockScSocket.ts';

test('WsTransport connects only after handshake probe succeeds (numeric 0/1 booleans)', async () => {
  const scheduler = new FakeScheduler();
  const sockets: MockWebSocket[] = [];
  const statuses: ScConnectionStatus[] = [];

  const transport = new WsTransport({
    scheduler,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  transport.subscribeStatus((s) => statuses.push(s));

  assert.equal(transport.status, 'disconnected');
  assert.equal(transport.endpointUrl, null);
  assert.equal(transport.pendingRequestCount, 0);

  await assert.rejects(
    () => transport.sendRequest('check_elements', [1]),
    (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
  );

  const connectPromise = transport.connect('ws://127.0.0.1:8090');
  assert.equal(transport.status, 'connecting');
  assert.equal(sockets.length, 1);

  const ws = sockets[0]!;
  ws.simulateOpen();
  await flushMicrotasks();

  // Must remain 'connecting' after onopen until handshake probe responds!
  assert.equal(transport.status, 'connecting');
  assert.equal(ws.sentFrames.length, 1);
  assert.equal(ws.sentFrames[0]!.type, 'keynodes');
  assert.deepEqual(ws.sentFrames[0]!.payload, [{ command: 'find', idtf: 'nrel_main_idtf' }]);

  ws.simulateJsonMessage({
    id: ws.sentFrames[0]!.id,
    status: 1,
    event: 0,
    payload: [55],
    errors: [],
  });

  await connectPromise;
  assert.equal(transport.status, 'connected');
  assert.equal(transport.endpointUrl, 'ws://127.0.0.1:8090');
  assert.deepEqual(statuses, ['connecting', 'connected']);
  assert.equal(scheduler.pendingCount, 0);

  // Connecting again to the same already-connected URL is a no-op.
  await transport.connect('ws://127.0.0.1:8090');
  assert.equal(sockets.length, 1);

  await transport.disconnect();
  assert.equal(transport.status, 'disconnected');
});

test('WsTransport defeats OnOpen/OnMessage race by retrying silently dropped handshake probes', async () => {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;
  let probeCount = 0;

  const transport = new WsTransport({
    scheduler,
    handshakeTimeoutMs: 1_000,
    handshakeRetryDelayMs: 150,
    handshakeMaxAttempts: 3,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      socket.onSend = (_raw, frame, ws) => {
        probeCount++;
        // First 2 probes are silently dropped (sc-server IsSessionValid === false); 3rd succeeds!
        if (probeCount === 3) {
          replyHandshakeProbe(ws, frame, 777);
        }
      };
      return socket;
    },
  });

  const connectPromise = transport.connect('ws://localhost:8090');
  socket.simulateOpen();
  await flushMicrotasks();
  assert.equal(probeCount, 1);
  assert.equal(transport.status, 'connecting');

  // Timeout attempt 1 (1000ms) + retry delay (150ms) -> attempt 2 sent
  await scheduler.advanceBy(1_000);
  assert.equal(probeCount, 1);
  await scheduler.advanceBy(150);
  assert.equal(probeCount, 2);
  assert.equal(transport.status, 'connecting');

  // Timeout attempt 2 (1000ms) + retry delay (150ms) -> attempt 3 succeeds!
  await scheduler.advanceBy(1_150);
  await connectPromise;
  assert.equal(probeCount, 3);
  assert.equal(transport.status, 'connected');
  assert.equal(scheduler.pendingCount, 0);

  await transport.disconnect();
});

test('WsTransport fails with HANDSHAKE_FAILED when all handshake probes time out or server rejects', async () => {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;

  const transport = new WsTransport({
    scheduler,
    handshakeTimeoutMs: 500,
    handshakeRetryDelayMs: 100,
    handshakeMaxAttempts: 2,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      return socket;
    },
  });

  const connectPromise = transport.connect('ws://localhost:8090');
  socket.simulateOpen();
  await flushMicrotasks();

  await scheduler.advanceBy(500 + 100 + 500);
  await assert.rejects(
    () => connectPromise,
    (err: unknown) => err instanceof ScServerError && err.code === 'HANDSHAKE_FAILED',
  );
  assert.equal(transport.status, 'error');
  assert.equal(socket.readyState, WS_READY_STATE.CLOSED);
  assert.equal(scheduler.pendingCount, 0);

  // Server explicit rejection during handshake fails immediately without waiting for retries
  const connectPromise2 = transport.connect('ws://localhost:8090');
  socket.simulateOpen();
  await flushMicrotasks();
  socket.simulateJsonMessage({
    id: socket.sentFrames[0]!.id,
    status: 0,
    event: 0,
    payload: [],
    errors: ['session denied'],
  });
  await assert.rejects(
    () => connectPromise2,
    (err: unknown) => err instanceof ScServerError && err.code === 'HANDSHAKE_FAILED',
  );
  assert.equal(transport.status, 'error');
});

test('WsTransport handles already-open synchronous socket and webSocketFactory exceptions', async () => {
  const scheduler = new FakeScheduler();

  const throwingTransport = new WsTransport({
    scheduler,
    webSocketFactory: () => {
      throw new Error('Invalid ws URL');
    },
  });
  await assert.rejects(
    () => throwingTransport.connect('not-a-ws-url'),
    (err: unknown) => err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED',
  );
  assert.equal(throwingTransport.status, 'error');

  // Synchronous pre-opened mock socket
  const syncTransport = new WsTransport({
    scheduler,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url, WS_READY_STATE.OPEN);
      ws.onSend = (_raw, frame, s) => {
        replyHandshakeProbe(s, frame, 42);
      };
      return ws;
    },
  });
  await syncTransport.connect('ws://localhost:8090');
  assert.equal(syncTransport.status, 'connected');
  await syncTransport.disconnect();
});

test('WsTransport enforces per-request timeouts and ignores late responses safely', async () => {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;
  const protocolErrors: ScServerError[] = [];

  const transport = new WsTransport({
    scheduler,
    requestTimeoutMs: 2_000,
    onProtocolError: (err) => protocolErrors.push(err),
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      socket.onSend = (_raw, frame, s) => {
        replyHandshakeProbe(s, frame);
      };
      return socket;
    },
  });

  const p = transport.connect('ws://localhost:8090');
  socket.simulateOpen();
  await p;

  const rpcPromise = transport.sendRequest('check_elements', [10, 20], { timeoutMs: 400 });
  assert.equal(transport.pendingRequestCount, 1);
  const sentId = socket.sentFrames[socket.sentFrames.length - 1]!.id;

  await scheduler.advanceBy(400);
  await assert.rejects(
    () => rpcPromise,
    (err: unknown) =>
      err instanceof ScServerError && err.code === 'TRANSPORT_TIMEOUT' && err.action === 'check_elements',
  );
  assert.equal(transport.pendingRequestCount, 0);

  // Late response arrives after timeout — must not throw or emit protocol error!
  socket.simulateJsonMessage({ id: sentId, status: 1, event: 0, payload: [33, 33], errors: [] });
  assert.equal(protocolErrors.length, 0);

  await transport.disconnect();
});

test('WsTransport rejects in-flight RPCs on drop and reconnects with exponential backoff + jitter', async () => {
  const scheduler = new FakeScheduler();
  scheduler.randomValue = 1.0; // +20% jitter
  const sockets: MockWebSocket[] = [];
  const statuses: ScConnectionStatus[] = [];

  const transport = new WsTransport({
    scheduler,
    autoReconnect: true,
    reconnectBaseDelayMs: 1_000,
    reconnectMaxDelayMs: 4_000,
    reconnectJitterRatio: 0.2,
    handshakeTimeoutMs: 500,
    handshakeMaxAttempts: 1,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  transport.subscribeStatus((s) => statuses.push(s));

  const connectPromise = transport.connect('ws://localhost:8090');
  sockets[0]!.onSend = (_r, f, s) => {
    replyHandshakeProbe(s, f);
  };
  sockets[0]!.simulateOpen();
  await connectPromise;
  assert.equal(transport.status, 'connected');

  // Start 2 in-flight requests then drop the connection unexpectedly
  const req1 = transport.sendRequest('check_elements', [1]);
  const req2 = transport.sendRequest('delete_elements', [2]);
  assert.equal(transport.pendingRequestCount, 2);

  sockets[0]!.simulateRemoteClose(1006, 'Network reset');
  await assert.rejects(
    () => req1,
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
  );
  await assert.rejects(
    () => req2,
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
  );
  assert.equal(transport.pendingRequestCount, 0);
  assert.equal(transport.status, 'reconnecting');

  // Attempt 0 backoff: 1000 * 1.2 = 1200ms
  await scheduler.advanceBy(1_199);
  assert.equal(sockets.length, 1);
  await scheduler.advanceBy(1);
  assert.equal(sockets.length, 2);

  // Attempt 1 fails immediately on close -> Attempt 1 backoff: 2000 * 1.2 = 2400ms
  sockets[1]!.simulateRemoteClose(1006, 'Still down');
  await flushMicrotasks();
  assert.equal(transport.status, 'reconnecting');

  await scheduler.advanceBy(2_399);
  assert.equal(sockets.length, 2);
  await scheduler.advanceBy(1);
  assert.equal(sockets.length, 3);

  // Attempt 2 succeeds!
  sockets[2]!.onSend = (_r, f, s) => {
    replyHandshakeProbe(s, f);
  };
  sockets[2]!.simulateOpen();
  await flushMicrotasks();
  assert.equal(transport.status, 'connected');
  assert.deepEqual(statuses, ['connecting', 'connected', 'reconnecting', 'connected']);

  await transport.disconnect();
  assert.equal(scheduler.pendingCount, 0);
});

test('WsTransport transitions to error when maxReconnectAttempts reached or autoReconnect is false', async () => {
  const scheduler = new FakeScheduler();
  scheduler.randomValue = 0.5;
  const sockets: MockWebSocket[] = [];

  const transport = new WsTransport({
    scheduler,
    autoReconnect: true,
    reconnectBaseDelayMs: 500,
    reconnectJitterRatio: 0,
    maxReconnectAttempts: 1,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });

  const p = transport.connect('ws://localhost:8090');
  sockets[0]!.onSend = (_r, f, s) => {
    replyHandshakeProbe(s, f);
  };
  sockets[0]!.simulateOpen();
  await p;

  sockets[0]!.simulateRemoteClose();
  assert.equal(transport.status, 'reconnecting');
  await scheduler.advanceBy(500);
  assert.equal(sockets.length, 2);

  // Second socket fails -> maxReconnectAttempts (1) exhausted -> 'error'
  sockets[1]!.simulateRemoteClose();
  await flushMicrotasks();
  assert.equal(transport.status, 'error');
  assert.equal(scheduler.pendingCount, 0);

  // autoReconnect: false goes directly to 'error'
  let noReconnectSocket!: MockWebSocket;
  const noReconnect = new WsTransport({
    scheduler,
    autoReconnect: false,
    webSocketFactory: (url) => {
      noReconnectSocket = new MockWebSocket(url);
      noReconnectSocket.onSend = (_r, f, s) => {
        replyHandshakeProbe(s, f);
      };
      return noReconnectSocket;
    },
  });
  const p2 = noReconnect.connect('ws://localhost:8090');
  noReconnectSocket.simulateOpen();
  await p2;
  noReconnectSocket.simulateRemoteClose();
  assert.equal(noReconnect.status, 'error');
});

test('WsTransport dispatches event frames (including eventId === 0 and event: 1) and isolates malformed frames', async () => {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;
  const receivedEvents: ScWireEventFrame[] = [];
  const protocolErrors: ScServerError[] = [];

  const transport = new WsTransport({
    scheduler,
    onProtocolError: (err) => protocolErrors.push(err),
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      socket.onSend = (_r, f, s) => {
        replyHandshakeProbe(s, f);
      };
      return socket;
    },
  });

  const unsubscribe = transport.subscribeEvent((frame) => receivedEvents.push(frame));

  const p = transport.connect('ws://localhost:8090');
  socket.simulateOpen();
  await p;

  // Event ID 0 with numeric event: 1 (sc-server@0.10.2 exact wire format!)
  socket.simulateJsonMessage({ id: 0, status: 1, event: 1, payload: [100, 200, 300], errors: [] });
  // Event ID 5 with boolean event: true
  socket.simulateJsonMessage({ id: 5, status: true, event: true, payload: [400, 500, 600], errors: [] });

  assert.deepEqual(receivedEvents, [
    { eventId: 0, subscribedAddr: 100, connectorAddr: 200, otherAddr: 300 },
    { eventId: 5, subscribedAddr: 400, connectorAddr: 500, otherAddr: 600 },
  ]);

  // Malformed frames must report via onProtocolError without throwing
  socket.simulateRawMessage(12345);
  socket.simulateRawMessage('{bad json');
  socket.simulateRawMessage('[1,2,3]');
  socket.simulateJsonMessage({ status: 1, event: 0, payload: [] }); // missing id
  socket.simulateJsonMessage({ id: -1, status: 1, event: 1, payload: [1, 2, 3] }); // negative eventId
  socket.simulateJsonMessage({ id: 0, status: 1, event: 1, payload: [1, 2] }); // too short tuple
  socket.simulateJsonMessage({ id: 0, status: 1, event: 1, payload: [1, 'bad', 3] }); // non-integer addr
  assert.equal(protocolErrors.length, 7);
  assert.ok(protocolErrors.every((e) => e.code === 'PROTOCOL_ERROR'));

  // Unsubscribe stops further delivery
  unsubscribe();
  socket.simulateJsonMessage({ id: 0, status: 1, event: 1, payload: [1, 2, 3], errors: [] });
  assert.equal(receivedEvents.length, 2);

  await transport.disconnect();
});

test('WsTransport disconnect cancels pending reconnect and ignores late socket callbacks', async () => {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;

  const transport = new WsTransport({
    scheduler,
    autoReconnect: true,
    reconnectBaseDelayMs: 1_000,
    reconnectJitterRatio: 0,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      socket.onSend = (_r, f, s) => {
        replyHandshakeProbe(s, f);
      };
      return socket;
    },
  });

  const p = transport.connect('ws://localhost:8090');
  socket.simulateOpen();
  await p;

  const oldSocket = socket;
  oldSocket.simulateRemoteClose();
  assert.equal(transport.status, 'reconnecting');
  assert.equal(scheduler.pendingCount, 1);

  await transport.disconnect();
  assert.equal(transport.status, 'disconnected');
  assert.equal(scheduler.pendingCount, 0);

  // Advancing time must not reopen socket
  await scheduler.advanceBy(10_000);
  assert.equal(transport.status, 'disconnected');
  assert.equal(socket, oldSocket);
});

test('computeBackoffDelayMs and parseIncomingWireFrame handle edge boundaries cleanly', () => {
  assert.equal(computeBackoffDelayMs(0, 1_000, 15_000, 0, 0.5), 1_000);
  assert.equal(computeBackoffDelayMs(1, 1_000, 15_000, 0, 0.5), 2_000);
  assert.equal(computeBackoffDelayMs(4, 1_000, 15_000, 0, 0.5), 15_000); // capped at maxDelayMs
  assert.equal(computeBackoffDelayMs(0, 1_000, 15_000, 0.2, 0), 800);
  assert.equal(computeBackoffDelayMs(0, 1_000, 15_000, 0.2, 1), 1_200);

  const parsedResp = parseIncomingWireFrame({
    data: JSON.stringify({ id: 7, status: 0, event: 0, payload: null, errors: {} }),
  });
  assert.equal(parsedResp.kind, 'response');
  if (parsedResp.kind === 'response') {
    assert.equal(parsedResp.response.id, 7);
    assert.equal(parsedResp.response.status, false);
    assert.equal(parsedResp.response.event, false);
    assert.deepEqual(parsedResp.response.errors, []);
  }

  // Negative ScAddr in event payload must be rejected as PROTOCOL_ERROR
  const negativeEvent = parseIncomingWireFrame({
    data: JSON.stringify({ id: 0, status: 1, event: 1, payload: [-1, 0, 0], errors: [] }),
  });
  assert.equal(negativeEvent.kind, 'error');

  // NaN jitter / random values must never produce NaN backoff delays
  assert.equal(computeBackoffDelayMs(0, 1_000, 15_000, Number.NaN, 0.5), 1_000);
  assert.equal(computeBackoffDelayMs(0, 1_000, 15_000, 0.2, Number.NaN), 1_000);
});

test('WsTransport handles re-entrant disconnect/connect inside status listeners without leaking timers or hijacking sessions', async () => {
  // 1. Re-entrant connect(url2) inside 'connected' listener must NOT prematurely resolve url2!
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    let p2: Promise<void> | undefined;
    let p2Settled = false;
    transport.subscribeStatus((s) => {
      if (s === 'connected' && sockets.length === 1) {
        p2 = transport.connect('ws://backup:8090').then(() => {
          p2Settled = true;
        });
      }
    });

    const p1 = transport.connect('ws://primary:8090');
    sockets[0]!.onSend = (_r, f, ws) => {
      replyHandshakeProbe(ws, f);
    };
    sockets[0]!.simulateOpen();
    await p1;
    await flushMicrotasks();

    assert.equal(sockets.length, 2);
    assert.equal(p2Settled, false, 'Second connect must wait for its own handshake');
    assert.equal(transport.status, 'connecting');
    assert.equal(transport.endpointUrl, 'ws://backup:8090');

    sockets[1]!.onSend = (_r, f, ws) => {
      replyHandshakeProbe(ws, f);
    };
    sockets[1]!.simulateOpen();
    await p2;
    assert.equal(p2Settled, true);
    assert.equal(transport.status, 'connected');
    await transport.disconnect();
  }

  // 2. Re-entrant disconnect() inside 'connecting' listener must abort cleanly without opening a zombie socket
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    transport.subscribeStatus((s) => {
      if (s === 'connecting') {
        void transport.disconnect();
      }
    });
    await assert.rejects(
      () => transport.connect('ws://aborted:8090'),
      (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
    );
    assert.equal(sockets.length, 0);
    assert.equal(transport.status, 'disconnected');
    assert.equal(scheduler.pendingCount, 0);
  }

  // 3. Re-entrant disconnect() and connect(backup) inside 'reconnecting' listener must not leak or hijack timers
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      reconnectBaseDelayMs: 500,
      reconnectJitterRatio: 0,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const p = transport.connect('ws://primary:8090');
    sockets[0]!.onSend = (_r, f, ws) => {
      replyHandshakeProbe(ws, f);
    };
    sockets[0]!.simulateOpen();
    await p;

    const unsub = transport.subscribeStatus((s) => {
      if (s === 'reconnecting') {
        void transport.disconnect();
      }
    });
    sockets[0]!.simulateRemoteClose();
    assert.equal(transport.status, 'disconnected');
    assert.equal(scheduler.pendingCount, 0, 'disconnect() inside reconnecting listener must leave 0 pending timers');
    unsub();

    // Now test re-entrant connect(backup) inside 'reconnecting'
    const pPrimary = transport.connect('ws://primary:8090');
    sockets[1]!.onSend = (_r, f, ws) => {
      replyHandshakeProbe(ws, f);
    };
    sockets[1]!.simulateOpen();
    await pPrimary;

    let backupPromise: Promise<void> | undefined;
    transport.subscribeStatus((s) => {
      if (s === 'reconnecting' && backupPromise === undefined) {
        backupPromise = transport.connect('ws://backup:8090');
      }
    });
    sockets[1]!.simulateRemoteClose();
    assert.equal(sockets.length, 3);
    sockets[2]!.onSend = (_r, f, ws) => {
      replyHandshakeProbe(ws, f);
    };
    sockets[2]!.simulateOpen();
    await backupPromise;
    assert.equal(transport.status, 'connected');
    assert.equal(transport.endpointUrl, 'ws://backup:8090');

    // Advancing past old reconnect delay must NOT kill the backup connection!
    await scheduler.advanceBy(2_000);
    assert.equal(sockets.length, 3);
    assert.equal(transport.status, 'connected');
    await transport.disconnect();
  }
});

test('WsTransport handles already-closed socket, synchronous send() throw, connect(url2) mid-handshake, and NaN options', async () => {
  const scheduler = new FakeScheduler();

  // Already-CLOSED socket returned by factory rejects immediately instead of hanging
  const closedTransport = new WsTransport({
    scheduler,
    webSocketFactory: (url) => new MockWebSocket(url, WS_READY_STATE.CLOSED),
  });
  await assert.rejects(
    () => closedTransport.connect('ws://closed:8090'),
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
  );
  assert.equal(closedTransport.status, 'error');

  // NaN options actually fall back to defaults (3 handshake attempts, 10_000ms request timeout, 0.2 jitter)
  {
    const nanScheduler = new FakeScheduler();
    nanScheduler.randomValue = 1; // with default jitter 0.2, 1000ms -> 1200ms
    const nanSockets: MockWebSocket[] = [];
    let probeCount = 0;
    const nanTransport = new WsTransport({
      scheduler: nanScheduler,
      handshakeTimeoutMs: 100,
      handshakeRetryDelayMs: 50,
      handshakeMaxAttempts: Number.NaN,
      requestTimeoutMs: Number.NaN,
      reconnectBaseDelayMs: 1_000,
      reconnectJitterRatio: Number.NaN,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        ws.onSend = (_r, f, sock) => {
          if (f.type === 'keynodes') {
            probeCount++;
            // Drop probes 1 & 2, reply on probe 3 (proving handshakeMaxAttempts fell back to 3!)
            if (probeCount === 3) replyHandshakeProbe(sock, f);
          }
        };
        nanSockets.push(ws);
        return ws;
      },
    });
    const pNan = nanTransport.connect('ws://nan-opts:8090');
    nanSockets[0]!.simulateOpen();
    await nanScheduler.advanceBy(300);
    await pNan;
    assert.equal(probeCount, 3, 'handshakeMaxAttempts: NaN must fall back to 3');

    // Request with omitted timeout must use fallback 10_000ms
    const reqP = nanTransport.sendRequest('check_elements', [1]);
    await nanScheduler.advanceBy(9_999);
    assert.equal(nanTransport.pendingRequestCount, 1);
    await nanScheduler.advanceBy(1);
    await assert.rejects(
      () => reqP,
      (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_TIMEOUT',
    );

    // Drop triggers reconnect with fallback jitterRatio = 0.2 (1000 * 1.2 = 1200ms)
    nanSockets[0]!.simulateRemoteClose();
    assert.equal(nanScheduler.recordedDelays[nanScheduler.recordedDelays.length - 1], 1_200);
    await nanTransport.disconnect();
  }

  // Synchronous ws.send() throw during handshake fails cleanly with HANDSHAKE_FAILED
  const sendThrowHandshake = new WsTransport({
    scheduler,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url, WS_READY_STATE.OPEN);
      ws.sendError = new Error('Broken pipe');
      return ws;
    },
  });
  await assert.rejects(
    () => sendThrowHandshake.connect('ws://broken:8090'),
    (e: unknown) => e instanceof ScServerError && e.code === 'HANDSHAKE_FAILED',
  );
  assert.equal(sendThrowHandshake.status, 'error');

  // connect(url2) while url1 is sleeping between handshake retries cancels url1 cleanly
  const sockets: MockWebSocket[] = [];
  const switchTransport = new WsTransport({
    scheduler,
    handshakeTimeoutMs: 200,
    handshakeRetryDelayMs: 500,
    handshakeMaxAttempts: 3,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  const p1 = switchTransport.connect('ws://first:8090');
  sockets[0]!.simulateOpen();
  await scheduler.advanceBy(200); // now sleeping in waitHandshakeRetry
  assert.equal(scheduler.pendingCount, 1);

  const p2 = switchTransport.connect('ws://second:8090');
  await assert.rejects(
    () => p1,
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
  );
  sockets[1]!.onSend = (_r, f, ws) => {
    replyHandshakeProbe(ws, f);
  };
  sockets[1]!.simulateOpen();
  await p2;
  assert.equal(switchTransport.endpointUrl, 'ws://second:8090');

  // Synchronous ws.send() throw during normal RPC rejects immediately and leaves 0 pending requests/timers
  sockets[1]!.sendError = new Error('Write EPIPE');
  await assert.rejects(
    () => switchTransport.sendRequest('check_elements', [1], { timeoutMs: Number.NaN }),
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED' && e.action === 'check_elements',
  );
  assert.equal(switchTransport.pendingRequestCount, 0);
  assert.equal(scheduler.pendingCount, 0);

  await switchTransport.disconnect();
});

test('createDefaultScheduler works with real Node timers in WsTransport without injecting FakeScheduler', async () => {
  const defaultScheduler = createDefaultScheduler();
  assert.ok(defaultScheduler.now() > 0);
  const rand = defaultScheduler.random();
  assert.ok(rand >= 0 && rand < 1);

  let socket!: MockWebSocket;
  const transport = new WsTransport({
    requestTimeoutMs: 25,
    handshakeTimeoutMs: 50,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      socket.onSend = (_r, f, ws) => {
        replyHandshakeProbe(ws, f);
      };
      return socket;
    },
  });

  await transport.connect('ws://real-timer:8090');
  assert.equal(transport.status, 'connected');

  // Stop auto-replying and confirm real timer rejects with TRANSPORT_TIMEOUT
  socket.onSend = undefined;
  await assert.rejects(
    () => transport.sendRequest('check_elements', [1], { timeoutMs: 20 }),
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_TIMEOUT',
  );
  assert.equal(transport.pendingRequestCount, 0);

  await transport.disconnect();
});

test('WsTransport aborts stuck CONNECTING sockets after connectTimeoutMs (initial and reconnect)', async () => {
  const scheduler = new FakeScheduler();
  const sockets: MockWebSocket[] = [];

  const transport = new WsTransport({
    scheduler,
    connectTimeoutMs: 300,
    reconnectBaseDelayMs: 500,
    reconnectJitterRatio: 0,
    maxReconnectAttempts: 1,
    webSocketFactory: (url) => {
      const ws = new MockWebSocket(url, WS_READY_STATE.CONNECTING);
      sockets.push(ws);
      return ws;
    },
  });

  // 1. Initial connect hangs in CONNECTING -> fails with TRANSPORT_TIMEOUT and closes stuck socket
  const p1 = transport.connect('ws://blackhole:8090');
  assert.equal(scheduler.pendingCount, 1);
  await scheduler.advanceBy(299);
  assert.equal(transport.status, 'connecting');
  await scheduler.advanceBy(1);

  await assert.rejects(
    () => p1,
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_TIMEOUT',
  );
  assert.equal(transport.status, 'error');
  assert.equal(sockets[0]!.readyState, WS_READY_STATE.CLOSED);
  assert.equal(scheduler.pendingCount, 0);

  // 2. Successful connect clears connectTimer; subsequent reconnect that hangs in CONNECTING times out cleanly
  const p2 = transport.connect('ws://live:8090');
  sockets[1]!.onSend = (_r, f, ws) => {
    replyHandshakeProbe(ws, f);
  };
  sockets[1]!.simulateOpen();
  await p2;
  assert.equal(transport.status, 'connected');
  assert.equal(scheduler.pendingCount, 0);

  // Drop connection -> reconnect attempt 0 opens sockets[2] which never opens -> times out -> maxReconnectAttempts(1) -> error
  sockets[1]!.simulateRemoteClose();
  assert.equal(transport.status, 'reconnecting');
  await scheduler.advanceBy(500);
  assert.equal(sockets.length, 3);
  await scheduler.advanceBy(300);
  assert.equal(sockets[2]!.readyState, WS_READY_STATE.CLOSED);
  assert.equal(transport.status, 'error');
  assert.equal(scheduler.pendingCount, 0);
});

test('WsTransport uses WHATWG-legal close code on handshake failure, falls back on invalid disconnect code, and settles silent close during retry', async () => {
  const scheduler = new FakeScheduler();
  const protocolErrors: ScServerError[] = [];
  let socket!: MockWebSocket;

  // 1. Handshake failure closes socket with legal WHATWG code (4002), emitting 0 protocol errors!
  const transport = new WsTransport({
    scheduler,
    handshakeTimeoutMs: 100,
    handshakeMaxAttempts: 1,
    onProtocolError: (e) => protocolErrors.push(e),
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      return socket;
    },
  });

  const p1 = transport.connect('ws://silent:8090');
  socket.simulateOpen();
  await scheduler.advanceBy(100);
  await assert.rejects(
    () => p1,
    (e: unknown) => e instanceof ScServerError && e.code === 'HANDSHAKE_FAILED',
  );
  assert.equal(socket.readyState, WS_READY_STATE.CLOSED);
  assert.deepEqual(socket.closeCalls, [{ code: 4002, reason: 'Handshake failed' }]);
  assert.equal(protocolErrors.length, 0);

  // 2. Caller passing an invalid WHATWG close code to disconnect() reports error AND still falls back to ws.close()
  const p2 = transport.connect('ws://live:8090');
  socket.onSend = (_r, f, ws) => {
    replyHandshakeProbe(ws, f);
  };
  socket.simulateOpen();
  await p2;
  await transport.disconnect(1002, 'Illegal client code');
  assert.equal(socket.readyState, WS_READY_STATE.CLOSED, 'Fallback ws.close() must still close socket');
  assert.equal(protocolErrors.length, 1);
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(socket.closeCalls[0]!.code, undefined);

  // 3. Socket leaving OPEN silently between handshake retries must settle pendingConnect (never hang!)
  const transport3 = new WsTransport({
    scheduler,
    handshakeTimeoutMs: 100,
    handshakeRetryDelayMs: 50,
    handshakeMaxAttempts: 2,
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url);
      return socket;
    },
  });
  const p3 = transport3.connect('ws://silent-close:8090');
  socket.simulateOpen();
  await scheduler.advanceBy(100); // attempt 1 times out, now sleeping in waitHandshakeRetry
  socket.readyState = WS_READY_STATE.CLOSED; // closed without firing onclose!
  await scheduler.advanceBy(50);
  await assert.rejects(
    () => p3,
    (e: unknown) => e instanceof ScServerError && e.code === 'HANDSHAKE_FAILED',
  );
  assert.equal(transport3.status, 'error');
});

test('Regression C1: throwing statusListener never kills live socket (4002), never bypasses maxReconnectAttempts, never jams FSM', async () => {
  // 1a. Throw on 'connected' during initial connect: socket must stay OPEN, status 'connected', 2nd listener notified
  {
    const scheduler = new FakeScheduler();
    const protocolErrors: ScServerError[] = [];
    let socket!: MockWebSocket;
    const transport = new WsTransport({
      scheduler,
      onProtocolError: (e) => protocolErrors.push(e),
      webSocketFactory: (url) => {
        socket = new MockWebSocket(url);
        socket.onSend = (_r, f, ws) => {
          replyHandshakeProbe(ws, f);
        };
        return socket;
      },
    });
    const seenBySecond: string[] = [];
    transport.subscribeStatus((s) => {
      if (s === 'connected') throw new Error('UI crash on connected');
    });
    transport.subscribeStatus((s) => seenBySecond.push(s));

    const p = transport.connect('ws://c1-init:8090');
    socket.simulateOpen();
    await p;
    assert.equal(transport.status, 'connected');
    assert.equal(socket.readyState, WS_READY_STATE.OPEN);
    assert.equal(socket.closeCalls.length, 0);
    assert.deepEqual(seenBySecond, ['connecting', 'connected']);
    assert.equal(protocolErrors.length, 1);
    await transport.disconnect();
  }

  // 1b. Throw on 'connected' during reconnect: must NOT kill socket or bypass maxReconnectAttempts
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      reconnectBaseDelayMs: 100,
      reconnectJitterRatio: 0,
      maxReconnectAttempts: 2,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        ws.onSend = (_r, f, sock) => {
          replyHandshakeProbe(sock, f);
        };
        sockets.push(ws);
        return ws;
      },
    });
    const p = transport.connect('ws://c1-reconn:8090');
    sockets[0]!.simulateOpen();
    await p;

    let reconnectConnected = 0;
    transport.subscribeStatus((s) => {
      if (s === 'connected') {
        reconnectConnected++;
        throw new Error('Crash during reconnect connected');
      }
    });

    sockets[0]!.simulateRemoteClose();
    await scheduler.advanceBy(100);
    assert.equal(sockets.length, 2);
    sockets[1]!.simulateOpen();
    await flushMicrotasks();
    assert.equal(transport.status, 'connected');
    assert.equal(sockets[1]!.readyState, WS_READY_STATE.OPEN);
    assert.equal(reconnectConnected, 1);
    assert.equal(scheduler.pendingCount, 0);
    await transport.disconnect();
  }

  // 1c. Throw on 'connecting' must NOT jam FSM in 'connecting' with 0 sockets
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        ws.onSend = (_r, f, sock) => {
          replyHandshakeProbe(sock, f);
        };
        sockets.push(ws);
        return ws;
      },
    });
    transport.subscribeStatus((s) => {
      if (s === 'connecting') throw new Error('Crash on connecting');
    });
    const p = transport.connect('ws://c1-connecting:8090');
    assert.equal(sockets.length, 1);
    sockets[0]!.simulateOpen();
    await p;
    assert.equal(transport.status, 'connected');
    await transport.disconnect();
  }

  // 1d. Throw on 'reconnecting' must still schedule reconnectTimer
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      reconnectBaseDelayMs: 100,
      reconnectJitterRatio: 0,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        ws.onSend = (_r, f, sock) => {
          replyHandshakeProbe(sock, f);
        };
        sockets.push(ws);
        return ws;
      },
    });
    const p = transport.connect('ws://c1-reconnecting:8090');
    sockets[0]!.simulateOpen();
    await p;

    transport.subscribeStatus((s) => {
      if (s === 'reconnecting') throw new Error('Crash on reconnecting');
    });
    sockets[0]!.simulateRemoteClose();
    assert.equal(transport.status, 'reconnecting');
    assert.equal(scheduler.pendingCount, 1);
    await scheduler.advanceBy(100);
    assert.equal(sockets.length, 2);
    await transport.disconnect();
  }
});

test('Regression C2: throwing eventListener does not crash onmessage and delivers to remaining subscribers', async () => {
  const scheduler = new FakeScheduler();
  const protocolErrors: ScServerError[] = [];
  let socket!: MockWebSocket;
  const transport = new WsTransport({
    scheduler,
    onProtocolError: (e) => protocolErrors.push(e),
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      socket.onSend = (_r, f, ws) => {
        replyHandshakeProbe(ws, f);
      };
      return socket;
    },
  });
  await transport.connect('ws://c2-event:8090');

  let secondCalled = false;
  transport.subscribeEvent(() => {
    throw new Error('BOOM_EVENT_LISTENER');
  });
  transport.subscribeEvent((frame) => {
    if (frame.eventId === 0) secondCalled = true;
  });

  assert.doesNotThrow(() => {
    socket.simulateJsonMessage({ id: 0, status: 1, event: 1, payload: [10, 20, 30], errors: [] });
  });
  assert.equal(secondCalled, true);
  assert.equal(protocolErrors.length, 1);
  await transport.disconnect();
});

test('Regression C3 & M5: throwing onProtocolError never aborts disconnect(), and >123B UTF-8 reasons truncate cleanly without splitting surrogates', async () => {
  const scheduler = new FakeScheduler();
  let socket!: MockWebSocket;
  const transport = new WsTransport({
    scheduler,
    onProtocolError: () => {
      throw new Error('Logger crashed');
    },
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      socket.onSend = (_r, f, ws) => {
        replyHandshakeProbe(ws, f);
      };
      return socket;
    },
  });

  // C3: invalid close code + throwing onProtocolError must still finish teardown, reject pending RPCs, close socket, and reach 'disconnected'
  await transport.connect('ws://c3:8090');
  socket.onSend = undefined;
  const inflight = transport.sendRequest('check_elements', [1]);
  await transport.disconnect(1002, 'bad code');
  await assert.rejects(
    () => inflight,
    (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
  );
  assert.equal(transport.status, 'disconnected');
  assert.equal(transport.pendingRequestCount, 0);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(socket.readyState, WS_READY_STATE.CLOSED);

  // M5: Cyrillic (> 123 UTF-8 bytes) and 4-byte emoji surrogate pairs truncate cleanly <= 123 bytes with 0 protocol errors
  const protoErrors: ScServerError[] = [];
  const transportM5 = new WsTransport({
    scheduler,
    onProtocolError: (e) => protoErrors.push(e),
    webSocketFactory: (url) => {
      socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      socket.onSend = (_r, f, ws) => {
        replyHandshakeProbe(ws, f);
      };
      return socket;
    },
  });
  await transportM5.connect('ws://m5-cyr:8090');
  await transportM5.disconnect(1000, 'Ж'.repeat(70));
  assert.equal(protoErrors.length, 0);
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(socket.closeCalls[0]!.code, 1000);
  assert.ok(Buffer.byteLength(socket.closeCalls[0]!.reason!, 'utf8') <= 123);

  await transportM5.connect('ws://m5-emoji:8090');
  await transportM5.disconnect(1000, '🚀'.repeat(40));
  assert.equal(protoErrors.length, 0);
  const emojiReason = socket.closeCalls[0]!.reason!;
  assert.ok(Buffer.byteLength(emojiReason, 'utf8') <= 123);
  assert.equal(emojiReason, '🚀'.repeat(30), 'Truncated close reason must preserve whole UTF-16 surrogate pairs');
});

test('Regression C10, C12 & M8: clamps 32-bit timer delays, coalesces parallel connect(sameUrl), and validates handshakeIdtf', async () => {
  const MAX_INT32 = 2_147_483_647;

  // C10: delays > 2^31 - 1 clamp to MAX_INT32 instead of overflowing setTimeout to 1ms
  {
    const scheduler = new FakeScheduler();
    let socket!: MockWebSocket;
    const transport = new WsTransport({
      scheduler,
      connectTimeoutMs: 5_000_000_000,
      requestTimeoutMs: 4_000_000_000,
      webSocketFactory: (url) => {
        socket = new MockWebSocket(url);
        socket.onSend = (_r, f, ws) => {
          replyHandshakeProbe(ws, f);
        };
        return socket;
      },
    });
    const p = transport.connect('ws://c10:8090');
    assert.equal(scheduler.recordedDelays[0], MAX_INT32);
    socket.simulateOpen();
    await p;

    socket.onSend = undefined;
    const rpc = transport.sendRequest('check_elements', [1], { timeoutMs: 3_000_000_000 });
    assert.equal(scheduler.recordedDelays[scheduler.recordedDelays.length - 1], MAX_INT32);
    await transport.disconnect();
    await assert.rejects(
      () => rpc,
      (err: unknown) =>
        err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED' && /Client disconnect/.test(err.message),
    );
  }

  // C12: parallel connect(sameUrl) while 'connecting' opens only 1 socket and resolves both promises
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        ws.onSend = (_r, f, sock) => {
          replyHandshakeProbe(sock, f);
        };
        sockets.push(ws);
        return ws;
      },
    });
    const p1 = transport.connect('ws://same:8090');
    const p2 = transport.connect('ws://same:8090');
    assert.equal(sockets.length, 1);
    sockets[0]!.simulateOpen();
    await Promise.all([p1, p2]);
    assert.equal(sockets.length, 1);
    assert.equal(transport.status, 'connected');
    await transport.disconnect();
  }

  // C12 + C1 re-entrant: switching to url2 (or disconnecting) inside 'connecting' listener must NOT reject url2's promise
  {
    const scheduler = new FakeScheduler();
    const sockets: MockWebSocket[] = [];
    const transport = new WsTransport({
      scheduler,
      webSocketFactory: (url) => {
        const ws = new MockWebSocket(url);
        ws.onSend = (_r, f, sock) => {
          replyHandshakeProbe(sock, f);
        };
        sockets.push(ws);
        return ws;
      },
    });
    let p2!: Promise<void>;
    let switched = false;
    transport.subscribeStatus((s) => {
      if (s === 'connecting' && !switched) {
        switched = true;
        p2 = transport.connect('ws://url2:8090');
      }
    });
    const p1 = transport.connect('ws://url1:8090');
    await assert.rejects(
      () => p1,
      (e: unknown) => e instanceof ScServerError && e.code === 'TRANSPORT_CLOSED',
    );
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0]!.url, 'ws://url2:8090');
    sockets[0]!.simulateOpen();
    await p2;
    assert.equal(transport.status, 'connected');
    assert.equal(transport.endpointUrl, 'ws://url2:8090');
    await transport.disconnect();
  }

  // M8: empty / whitespace / Cyrillic handshakeIdtf falls back to canonical 'nrel_main_idtf'
  for (const badIdtf of ['', '   ', 'привет']) {
    const scheduler = new FakeScheduler();
    let socket!: MockWebSocket;
    const transport = new WsTransport({
      scheduler,
      handshakeIdtf: badIdtf,
      webSocketFactory: (url) => {
        socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
        socket.onSend = (_r, f, ws) => {
          replyHandshakeProbe(ws, f);
        };
        return socket;
      },
    });
    await transport.connect('ws://m8:8090');
    const probePayload = socket.sentFrames[0]!.payload as Array<{ idtf: string }>;
    assert.equal(probePayload[0]!.idtf, 'nrel_main_idtf');
    await transport.disconnect();
  }
});

test('Regression M12: WsTransport rejects malformed handshake payloads while accepting ScAddr::Empty [0]', async () => {
  for (const badPayload of ['not-an-array', [], [1, 2], ['101'], [-1], undefined]) {
    const scheduler = new FakeScheduler();
    const transport = new WsTransport({
      scheduler,
      handshakeTimeoutMs: 200,
      handshakeMaxAttempts: 1,
      webSocketFactory: (url) => {
        const socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
        socket.onSend = (_r, f, ws) => {
          ws.simulateJsonMessage({ id: f.id, status: 1, event: 0, payload: badPayload, errors: [] });
        };
        return socket;
      },
    });

    await assert.rejects(
      () => transport.connect('ws://non-sc-server:8090'),
      (e: unknown) =>
        e instanceof ScServerError && e.code === 'HANDSHAKE_FAILED' && /invalid keynodes payload/.test(e.message),
    );
    assert.notEqual(transport.status, 'connected');
    await transport.disconnect();
  }

  // Empty KB returns `[0]` (ScAddr::Empty), which must succeed
  const okTransport = new WsTransport({
    scheduler: new FakeScheduler(),
    webSocketFactory: (url) => {
      const socket = new MockWebSocket(url, WS_READY_STATE.OPEN);
      socket.onSend = (_r, f, ws) => {
        replyHandshakeProbe(ws, f, 0);
      };
      return socket;
    },
  });
  await okTransport.connect('ws://empty-kb:8090');
  assert.equal(okTransport.status, 'connected');
  await okTransport.disconnect();
});
