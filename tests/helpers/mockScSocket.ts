/*
 * Deterministic virtual scheduler and mock `WebSocketLike` for headless Stage 2 tests.
 * Also implements the minimal `OPEN` / event-listener surface needed to drive `ts-sc-client@0.5.0`
 * in wire-protocol contract tests without real network sockets.
 */

import {
  WS_READY_STATE,
  type OstisScheduler,
  type OstisTimerHandle,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../../src/ostis/types.ts';

interface ScheduledTask {
  readonly id: number;
  readonly runAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

/** Deterministic virtual timer/clock/random scheduler for instant, flake-free transport tests. */
export class FakeScheduler implements OstisScheduler {
  private currentMs = 0;
  private nextTimerId = 1;
  private readonly tasks = new Map<number, ScheduledTask>();
  randomValue = 0.5;
  readonly recordedDelays: number[] = [];

  setTimeout(callback: () => void, delayMs: number): OstisTimerHandle {
    const id = this.nextTimerId++;
    const normalizedDelay = Math.max(0, delayMs);
    this.recordedDelays.push(normalizedDelay);
    this.tasks.set(id, {
      id,
      runAt: this.currentMs + normalizedDelay,
      callback,
      cancelled: false,
    });
    return id;
  }

  clearTimeout(handle: OstisTimerHandle): void {
    if (typeof handle !== 'number') return;
    const task = this.tasks.get(handle);
    if (task !== undefined) {
      task.cancelled = true;
      this.tasks.delete(handle);
    }
  }

  now(): number {
    return this.currentMs;
  }

  random(): number {
    return this.randomValue;
  }

  /** Number of active, uncancelled timers currently scheduled. */
  get pendingCount(): number {
    return this.tasks.size;
  }

  /** Advances virtual time by `deltaMs`, firing due timers in chronological order. */
  async advanceBy(deltaMs: number): Promise<void> {
    const targetMs = this.currentMs + Math.max(0, deltaMs);
    for (;;) {
      let nextTask: ScheduledTask | undefined;
      for (const task of this.tasks.values()) {
        if (task.cancelled || task.runAt > targetMs) continue;
        if (
          nextTask === undefined ||
          task.runAt < nextTask.runAt ||
          (task.runAt === nextTask.runAt && task.id < nextTask.id)
        ) {
          nextTask = task;
        }
      }
      if (nextTask === undefined) break;
      this.tasks.delete(nextTask.id);
      this.currentMs = nextTask.runAt;
      nextTask.callback();
      // Yield microtasks so chained async/await steps (e.g. handshake retries) schedule follow-up timers.
      await flushMicrotasks();
    }
    this.currentMs = targetMs;
  }
}

/** Yields several microtask turns so resolved promises propagate before assertions. */
export async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

/** Parsed outgoing JSON-RPC request frame captured by `MockWebSocket`. */
export interface CapturedWireFrame {
  readonly id: number;
  readonly type: string;
  readonly payload: unknown;
}

/**
 * In-memory `WebSocketLike` recording every sent raw frame and allowing tests to script
 * open, message, error, close, and silent-drop behaviors.
 */
export class MockWebSocket implements WebSocketLike {
  readonly OPEN = WS_READY_STATE.OPEN;
  readonly CONNECTING = WS_READY_STATE.CONNECTING;
  readonly CLOSING = WS_READY_STATE.CLOSING;
  readonly CLOSED = WS_READY_STATE.CLOSED;

  readonly url: string;
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;

  readonly sentRawFrames: string[] = [];
  readonly sentFrames: CapturedWireFrame[] = [];
  readonly closeCalls: Array<{ readonly code?: number; readonly reason?: string }> = [];

  /** Optional hook invoked synchronously whenever `send(data)` is called. */
  onSend?: (raw: string, parsed: CapturedWireFrame, socket: MockWebSocket) => void;
  /** Optional error thrown synchronously by `send()`. */
  sendError?: Error;

  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(url: string, initialState: number = WS_READY_STATE.CONNECTING) {
    this.url = url;
    this.readyState = initialState;
  }

  addEventListener(event: string, listener: () => void): void {
    let set = this.listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }

  removeEventListener(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  send(data: string): void {
    if (this.sendError !== undefined) {
      throw this.sendError;
    }
    this.sentRawFrames.push(data);
    const parsed = JSON.parse(data) as CapturedWireFrame;
    this.sentFrames.push(parsed);
    this.onSend?.(data, parsed, this);
  }

  close(code?: number, reason?: string): void {
    // Enforce WHATWG WebSocket API close code & RFC 6455 123-byte UTF-8 reason rules.
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new Error(`InvalidAccessError: invalid close code ${code}`);
    }
    if (reason !== undefined && Buffer.byteLength(reason, 'utf8') > 123) {
      throw new SyntaxError('Reason must be less than 123 bytes');
    }
    this.closeCalls.push({ code, reason });
    if (this.readyState === WS_READY_STATE.CLOSED) return;
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? '', wasClean: true });
    for (const fn of this.listeners.get('close') ?? []) fn();
  }

  /** Simulates the WebSocket handshake completing (`readyState = OPEN` + `onopen`). */
  simulateOpen(): void {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.();
    for (const fn of this.listeners.get('open') ?? []) fn();
  }

  /** Delivers a raw frame payload (`string` or arbitrary value) to `onmessage`. */
  simulateRawMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  /** Delivers a JSON-serialized server frame to `onmessage`. */
  simulateJsonMessage(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** Simulates a socket-level error event. */
  simulateError(err: unknown): void {
    this.onerror?.(err);
    for (const fn of this.listeners.get('error') ?? []) fn();
  }

  /** Simulates an unexpected remote close. */
  simulateRemoteClose(code = 1006, reason = 'Abnormal closure'): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code, reason, wasClean: false });
    for (const fn of this.listeners.get('close') ?? []) fn();
  }
}

/** Auto-replies to the handshake probe (`keynodes: find`) with a valid `sc-server@0.10.2` numeric-boolean envelope. */
export function replyHandshakeProbe(socket: MockWebSocket, frame: CapturedWireFrame, addr = 101): boolean {
  if (
    frame.type === 'keynodes' &&
    Array.isArray(frame.payload) &&
    frame.payload.length === 1 &&
    typeof frame.payload[0] === 'object' &&
    frame.payload[0] !== null &&
    (frame.payload[0] as Record<string, unknown>)['command'] === 'find'
  ) {
    socket.simulateJsonMessage({
      id: frame.id,
      status: 1,
      event: 0,
      payload: [addr],
      errors: [],
    });
    return true;
  }
  return false;
}
