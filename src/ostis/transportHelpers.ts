/*
 * Pure stateless helpers for `WsTransport`: global timer scheduler, exponential backoff with jitter,
 * and strict incoming JSON frame parsing (`0|1` boolean coercion + `eventId >= 0` support).
 */

import {
  isValidScEventId,
  ScServerError,
  WS_READY_STATE,
  type OstisScheduler,
  type OstisTimerHandle,
  type ScRpcResponse,
  type ScWireAction,
  type ScWireEventFrame,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  type WsTransportOptions,
} from './types.ts';
import { normalizeWireErrors } from './wireCodec.ts';
import { isValidScAddr, isValidWireSystemIdtf, MAX_TIMER_DELAY_MS } from './wireValidation.ts';

const MAX_CLOSE_REASON_UTF8_BYTES = 123;

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 1_000;
const DEFAULT_HANDSHAKE_MAX_ATTEMPTS = 3;
const DEFAULT_HANDSHAKE_RETRY_DELAY_MS = 150;
const DEFAULT_HANDSHAKE_IDTF = 'nrel_main_idtf';
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 15_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;

/** Fully defaulted internal options object for `WsTransport`. */
export type ResolvedWsTransportOptions = Required<
  Pick<
    WsTransportOptions,
    | 'webSocketFactory'
    | 'requestTimeoutMs'
    | 'connectTimeoutMs'
    | 'handshakeTimeoutMs'
    | 'handshakeMaxAttempts'
    | 'handshakeRetryDelayMs'
    | 'handshakeIdtf'
    | 'autoReconnect'
    | 'reconnectBaseDelayMs'
    | 'reconnectMaxDelayMs'
    | 'reconnectJitterRatio'
    | 'maxReconnectAttempts'
    | 'scheduler'
  >
> & { readonly onProtocolError?: (error: ScServerError) => void };

function resolveFiniteNumber(value: number | undefined, fallback: number, min: number, max?: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const clampedLow = Math.max(min, value);
  return max !== undefined ? Math.min(max, clampedLow) : clampedLow;
}

function resolveMaxReconnectAttempts(value: number | undefined): number {
  if (value === undefined || Number.isNaN(value)) return Number.POSITIVE_INFINITY;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor(value));
}

/** Normalizes and bounds optional `WsTransportOptions` into concrete runtime defaults. */
export function resolveWsTransportOptions(options: WsTransportOptions): ResolvedWsTransportOptions {
  const handshakeIdtf =
    options.handshakeIdtf !== undefined && isValidWireSystemIdtf(options.handshakeIdtf)
      ? options.handshakeIdtf
      : DEFAULT_HANDSHAKE_IDTF;
  return {
    webSocketFactory: options.webSocketFactory,
    requestTimeoutMs: resolveFiniteNumber(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 1, MAX_TIMER_DELAY_MS),
    connectTimeoutMs: resolveFiniteNumber(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, 1, MAX_TIMER_DELAY_MS),
    handshakeTimeoutMs: resolveFiniteNumber(
      options.handshakeTimeoutMs,
      DEFAULT_HANDSHAKE_TIMEOUT_MS,
      1,
      MAX_TIMER_DELAY_MS,
    ),
    handshakeMaxAttempts: Math.floor(
      resolveFiniteNumber(options.handshakeMaxAttempts, DEFAULT_HANDSHAKE_MAX_ATTEMPTS, 1),
    ),
    handshakeRetryDelayMs: resolveFiniteNumber(
      options.handshakeRetryDelayMs,
      DEFAULT_HANDSHAKE_RETRY_DELAY_MS,
      0,
      MAX_TIMER_DELAY_MS,
    ),
    handshakeIdtf,
    autoReconnect: options.autoReconnect ?? true,
    reconnectBaseDelayMs: resolveFiniteNumber(
      options.reconnectBaseDelayMs,
      DEFAULT_RECONNECT_BASE_DELAY_MS,
      1,
      MAX_TIMER_DELAY_MS,
    ),
    reconnectMaxDelayMs: resolveFiniteNumber(
      options.reconnectMaxDelayMs,
      DEFAULT_RECONNECT_MAX_DELAY_MS,
      1,
      MAX_TIMER_DELAY_MS,
    ),
    reconnectJitterRatio: resolveFiniteNumber(options.reconnectJitterRatio, DEFAULT_RECONNECT_JITTER_RATIO, 0, 1),
    maxReconnectAttempts: resolveMaxReconnectAttempts(options.maxReconnectAttempts),
    scheduler: options.scheduler ?? createDefaultScheduler(),
    onProtocolError: options.onProtocolError,
  };
}

/** Resolves a per-request timeout clamped to 32-bit `setTimeout` safe bounds. */
export function resolveRequestTimeoutMs(rawTimeout: number | undefined, defaultTimeoutMs: number): number {
  return rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout >= 1
    ? Math.min(MAX_TIMER_DELAY_MS, rawTimeout)
    : defaultTimeoutMs;
}

interface GlobalTimerHost {
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/** Discriminated result of parsing one incoming WebSocket frame from `sc-server`. */
export type ParsedIncomingFrame =
  | { readonly kind: 'event'; readonly frame: ScWireEventFrame }
  | { readonly kind: 'response'; readonly response: ScRpcResponse<unknown> }
  | { readonly kind: 'error'; readonly error: ScServerError };

/** Creates a scheduler backed by `globalThis.setTimeout`/`clearTimeout`, `Date.now`, and `Math.random`. */
export function createDefaultScheduler(): OstisScheduler {
  const host = globalThis as unknown as GlobalTimerHost;
  return {
    setTimeout(callback: () => void, delayMs: number): OstisTimerHandle {
      if (typeof host.setTimeout !== 'function') {
        throw new ScServerError('TRANSPORT_CLOSED', 'No global setTimeout available; pass a custom OstisScheduler');
      }
      return host.setTimeout(callback, delayMs);
    },
    clearTimeout(handle: OstisTimerHandle): void {
      if (typeof host.clearTimeout === 'function') {
        host.clearTimeout(handle);
      }
    },
    now(): number {
      return Date.now();
    },
    random(): number {
      return Math.random();
    },
  };
}

/** Computes exponential backoff delay with symmetric jitter clamped to `[0, Infinity)`. */
export function computeBackoffDelayMs(
  attemptIndex: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
  randomValue: number,
): number {
  const raw = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attemptIndex));
  if (!Number.isFinite(jitterRatio) || jitterRatio <= 0) return Math.max(0, Math.round(raw));
  const boundedJitter = Math.min(1, jitterRatio);
  const safeRandom = Number.isFinite(randomValue) ? Math.min(1, Math.max(0, randomValue)) : 0.5;
  const factor = 1 + (safeRandom * 2 - 1) * boundedJitter;
  return Math.max(0, Math.round(raw * factor));
}

/**
 * Parses and normalizes one incoming `sc-server@0.10.2+` WebSocket text frame.
 * Coerces numeric `0`/`1` `status` and `event` fields to booleans and accepts `eventId === 0`.
 */
export function parseIncomingWireFrame(event: WebSocketMessageEventLike): ParsedIncomingFrame {
  if (typeof event.data !== 'string') {
    return {
      kind: 'error',
      error: new ScServerError('PROTOCOL_ERROR', `Expected string WebSocket message frame, got ${typeof event.data}`),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(event.data);
  } catch (err) {
    return {
      kind: 'error',
      error: new ScServerError('PROTOCOL_ERROR', 'Malformed JSON frame from sc-server', { cause: err }),
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      kind: 'error',
      error: new ScServerError('PROTOCOL_ERROR', 'Expected JSON object frame from sc-server'),
    };
  }

  const record = parsed as Record<string, unknown>;
  const id = record['id'];
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    return {
      kind: 'error',
      error: new ScServerError('PROTOCOL_ERROR', 'sc-server frame is missing integer "id"'),
    };
  }

  // Coerce numeric 0/1 booleans serialized by sc-server@0.10.2!
  const isEvent = Boolean(record['event']);
  const status = Boolean(record['status']);

  if (isEvent) {
    if (!isValidScEventId(id)) {
      return {
        kind: 'error',
        error: new ScServerError('PROTOCOL_ERROR', `Invalid sc-server event id: ${id}`),
      };
    }
    const payload = record['payload'];
    if (!Array.isArray(payload) || payload.length < 3) {
      return {
        kind: 'error',
        error: new ScServerError('PROTOCOL_ERROR', `Event #${id} payload must be a 3-element addr tuple`),
      };
    }
    const subscribedAddr = payload[0];
    const connectorAddr = payload[1];
    const otherAddr = payload[2];
    if (
      !isValidScAddr(subscribedAddr, true) ||
      !isValidScAddr(connectorAddr, true) ||
      !isValidScAddr(otherAddr, true)
    ) {
      return {
        kind: 'error',
        error: new ScServerError('PROTOCOL_ERROR', `Event #${id} payload contains invalid ScAddr`),
      };
    }
    return {
      kind: 'event',
      frame: { eventId: id, subscribedAddr, connectorAddr, otherAddr },
    };
  }

  return {
    kind: 'response',
    response: {
      id,
      status,
      event: false,
      payload: record['payload'],
      errors: normalizeWireErrors(record['errors']),
    },
  };
}

/** Encodes one outgoing JSON-RPC frame, splicing pre-serialized raw payload JSON when supplied. */
export function encodeOutgoingWireFrame(
  id: number,
  action: ScWireAction,
  payload: unknown,
  rawPayloadJson?: string,
): string {
  return rawPayloadJson !== undefined
    ? `{"id":${id},"type":${JSON.stringify(action)},"payload":${rawPayloadJson}}`
    : JSON.stringify({ id, type: action, payload });
}

/** Formats a typed `TRANSPORT_CLOSED` error from a `WebSocketCloseEventLike`. */
export function buildSocketCloseError(event: WebSocketCloseEventLike, cause: unknown): ScServerError {
  const codeSuffix = event.code !== undefined ? ` (code ${event.code})` : '';
  const reasonSuffix = event.reason ? `: ${event.reason}` : '';
  return new ScServerError('TRANSPORT_CLOSED', `WebSocket closed${codeSuffix}${reasonSuffix}`, { cause });
}

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting UTF-16 surrogate pairs. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  let usedBytes = 0;
  let endIndex = 0;
  while (endIndex < text.length) {
    const cp = text.codePointAt(endIndex)!;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (usedBytes + charBytes > maxBytes) break;
    usedBytes += charBytes;
    endIndex += cp > 0xffff ? 2 : 1;
  }
  return endIndex === text.length ? text : text.slice(0, endIndex);
}

/** Invokes `onProtocolError` safely so a crashing error sink can never disrupt transport teardown or FSM transitions. */
export function safeReportProtocolError(
  onProtocolError: ((error: ScServerError) => void) | undefined,
  error: ScServerError,
): void {
  if (onProtocolError === undefined) return;
  try {
    onProtocolError(error);
  } catch (callbackErr) {
    void callbackErr;
  }
}

/** Clears handlers on `ws` and optionally closes it when still `CONNECTING` or `OPEN`. */
export function detachSocket(
  ws: WebSocketLike | null,
  options?: {
    readonly close?: boolean;
    readonly code?: number;
    readonly reason?: string;
    readonly onProtocolError?: (error: ScServerError) => void;
  },
): void {
  if (ws === null) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  if (options?.close && (ws.readyState === WS_READY_STATE.CONNECTING || ws.readyState === WS_READY_STATE.OPEN)) {
    const safeReason = truncateUtf8Bytes(options.reason ?? 'Closing socket', MAX_CLOSE_REASON_UTF8_BYTES);
    try {
      ws.close(options.code ?? 1000, safeReason);
    } catch (err) {
      safeReportProtocolError(
        options.onProtocolError,
        new ScServerError('TRANSPORT_CLOSED', 'Socket close threw synchronously', { cause: err }),
      );
      try {
        ws.close();
      } catch (fallbackErr) {
        safeReportProtocolError(
          options.onProtocolError,
          new ScServerError('TRANSPORT_CLOSED', 'Fallback socket close threw synchronously', { cause: fallbackErr }),
        );
      }
    }
  }
}

/** Invokes every currently registered listener in a snapshot, isolating exceptions and skipping removed listeners. */
export function notifyListeners<T>(
  listeners: ReadonlySet<(value: T) => void>,
  value: T,
  onProtocolError?: (error: ScServerError) => void,
): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      try {
        listener(value);
      } catch (err) {
        safeReportProtocolError(
          onProtocolError,
          new ScServerError('PROTOCOL_ERROR', 'Transport listener threw synchronously', { cause: err }),
        );
      }
    }
  }
}

/** Tracked in-flight JSON-RPC request awaiting a server reply or timeout. */
export interface PendingRpcRequest {
  readonly action: ScWireAction;
  readonly timer: OstisTimerHandle;
  readonly resolve: (response: ScRpcResponse<unknown>) => void;
  readonly reject: (error: ScServerError) => void;
}

/** Clears timers and rejects every pending request in `pendingMap` with an action-tagged clone of `error`. */
export function rejectAllPendingRpcRequests(
  pendingMap: Map<number, PendingRpcRequest>,
  scheduler: OstisScheduler,
  error: ScServerError,
): void {
  for (const [id, pending] of pendingMap) {
    scheduler.clearTimeout(pending.timer);
    pendingMap.delete(id);
    pending.reject(new ScServerError(error.code, error.message, { action: pending.action, cause: error.cause }));
  }
}

/** Registers timeout + pending slot and writes one encoded JSON-RPC frame onto an open socket. */
export function sendPendingRpcFrame<TPayload>(
  ws: WebSocketLike,
  pendingMap: Map<number, PendingRpcRequest>,
  scheduler: OstisScheduler,
  id: number,
  action: ScWireAction,
  frame: string,
  timeoutMs: number,
): Promise<ScRpcResponse<TPayload>> {
  return new Promise<ScRpcResponse<TPayload>>((resolve, reject) => {
    const timer = scheduler.setTimeout(() => {
      if (!pendingMap.delete(id)) return;
      reject(
        new ScServerError('TRANSPORT_TIMEOUT', `Request #${id} ("${action}") timed out after ${timeoutMs}ms`, {
          action,
        }),
      );
    }, timeoutMs);

    pendingMap.set(id, {
      action,
      timer,
      resolve: resolve as (response: ScRpcResponse<unknown>) => void,
      reject,
    });

    try {
      ws.send(frame);
    } catch (err) {
      scheduler.clearTimeout(timer);
      pendingMap.delete(id);
      reject(
        new ScServerError('TRANSPORT_CLOSED', `Failed to send request #${id} ("${action}")`, {
          action,
          cause: err,
        }),
      );
    }
  });
}
