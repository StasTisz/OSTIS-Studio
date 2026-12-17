/*
 * Pure ES2023 WebSocket transport for `sc-server@0.10.2+`.
 * Implements connection FSM, post-`onopen` handshake probe (defeating `OnOpen`/`OnMessage` race),
 * per-request timeouts, immediate reject on close, exponential backoff + jitter reconnect, and event routing.
 */

import type { ScConnectionStatus, ScConnectionStatusListener } from '../core/ostisBoundary.ts';
import {
  buildSocketCloseError,
  computeBackoffDelayMs,
  detachSocket,
  encodeOutgoingWireFrame,
  notifyListeners,
  parseIncomingWireFrame,
  resolveWsTransportOptions,
  type ResolvedWsTransportOptions,
} from './transportHelpers.ts';
import {
  ScServerError,
  WS_READY_STATE,
  type OstisTimerHandle,
  type ScRpcCallOptions,
  type ScRpcResponse,
  type ScRpcTransport,
  type ScWireAction,
  type ScWireEventListener,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  type WsTransportOptions,
} from './types.ts';

interface PendingRequest {
  readonly action: ScWireAction;
  readonly timer: OstisTimerHandle;
  readonly resolve: (response: ScRpcResponse<unknown>) => void;
  readonly reject: (error: ScServerError) => void;
}

interface PendingConnect {
  readonly resolve: () => void;
  readonly reject: (error: ScServerError) => void;
}

/**
 * Headless WebSocket JSON-RPC transport for `sc-server@0.10.2+`.
 * Injects `WebSocketLike` via `webSocketFactory` so the exact same implementation runs in browsers and Node tests.
 */
export class WsTransport implements ScRpcTransport {
  private readonly options: ResolvedWsTransportOptions;

  private _status: ScConnectionStatus = 'disconnected';
  private _endpointUrl: string | null = null;
  private socket: WebSocketLike | null = null;
  private sessionToken = 0;
  private nextRequestId = 0;
  private manualDisconnect = false;
  private reconnectAttempt = 0;
  private connectTimer: OstisTimerHandle | null = null;
  private reconnectTimer: OstisTimerHandle | null = null;
  private handshakeDelayTimer: OstisTimerHandle | null = null;
  private handshakeDelayCancel: (() => void) | null = null;
  private lastSocketError: unknown = undefined;

  private readonly pendingRequests = new Map<number, PendingRequest>();
  private pendingConnect: PendingConnect | null = null;
  private readonly statusListeners = new Set<ScConnectionStatusListener>();
  private readonly eventListeners = new Set<ScWireEventListener>();

  constructor(options: WsTransportOptions) {
    this.options = resolveWsTransportOptions(options);
  }

  /** Current connection lifecycle status. */
  get status(): ScConnectionStatus {
    return this._status;
  }

  /** Last endpoint URL passed to `connect()`, or `null` if never connected. */
  get endpointUrl(): string | null {
    return this._endpointUrl;
  }

  /** Count of currently in-flight RPC requests awaiting server response. */
  get pendingRequestCount(): number {
    return this.pendingRequests.size;
  }

  /** Subscribes to connection status changes; returns an unsubscribe callback. */
  subscribeStatus(listener: ScConnectionStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Subscribes to server-pushed `ScEvent` frames; returns an unsubscribe callback. */
  subscribeEvent(listener: ScWireEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  /** Connects to `url` and completes the post-`onopen` `sc-server` handshake probe before resolving. */
  async connect(url: string): Promise<void> {
    if (this._status === 'connected' && this._endpointUrl === url && this.socket?.readyState === WS_READY_STATE.OPEN) {
      return;
    }

    if (this.socket !== null || this.reconnectTimer !== null || this.pendingConnect !== null) {
      this.teardownCurrentConnection('Reconnecting to new session');
    }

    this._endpointUrl = url;
    this.manualDisconnect = false;
    this.reconnectAttempt = 0;
    const connectToken = ++this.sessionToken;
    this.setStatus('connecting');

    if (connectToken !== this.sessionToken || this.manualDisconnect) {
      throw new ScServerError('TRANSPORT_CLOSED', 'Connection aborted before socket open');
    }

    return new Promise<void>((resolve, reject) => {
      this.pendingConnect = { resolve, reject };
      this.openSocket(url, false);
    });
  }

  /** Cleanly closes the connection, cancels timers, and rejects any in-flight RPC calls. */
  async disconnect(code = 1000, reason = 'Client disconnect'): Promise<void> {
    this.manualDisconnect = true;
    this.teardownCurrentConnection(reason, code);
    this.setStatus('disconnected');
  }

  /** Sends one JSON-RPC request and resolves with its normalized response envelope. */
  async sendRequest<TPayload = unknown>(
    action: ScWireAction,
    payload: unknown,
    options?: ScRpcCallOptions & { readonly rawPayloadJson?: string },
  ): Promise<ScRpcResponse<TPayload>> {
    if (this._status !== 'connected' || this.socket === null || this.socket.readyState !== WS_READY_STATE.OPEN) {
      throw new ScServerError('TRANSPORT_CLOSED', `Cannot send "${action}": transport status is "${this._status}"`, {
        action,
      });
    }
    const rawTimeout = options?.timeoutMs;
    const timeoutMs =
      rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout >= 1
        ? rawTimeout
        : this.options.requestTimeoutMs;
    return this.sendRawRequest<TPayload>(action, payload, timeoutMs, options?.rawPayloadJson);
  }

  /* ----------------------------------------------------- Internals */

  private setStatus(next: ScConnectionStatus): void {
    if (this._status === next) return;
    this._status = next;
    notifyListeners(this.statusListeners, next);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      this.options.scheduler.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectTimer();
    if (this.reconnectTimer !== null) {
      this.options.scheduler.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.handshakeDelayTimer !== null) {
      this.options.scheduler.clearTimeout(this.handshakeDelayTimer);
      this.handshakeDelayTimer = null;
    }
    if (this.handshakeDelayCancel !== null) {
      const cancel = this.handshakeDelayCancel;
      this.handshakeDelayCancel = null;
      cancel();
    }
  }

  private detachCurrentSocket(close?: { readonly code?: number; readonly reason: string }): void {
    const ws = this.socket;
    this.socket = null;
    detachSocket(
      ws,
      close !== undefined
        ? { close: true, code: close.code, reason: close.reason, onProtocolError: this.options.onProtocolError }
        : undefined,
    );
  }

  private rejectAllPendingRequests(error: ScServerError): void {
    for (const [id, pending] of this.pendingRequests) {
      this.options.scheduler.clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
      pending.reject(new ScServerError(error.code, error.message, { action: pending.action, cause: error.cause }));
    }
  }

  private settlePendingConnect(error?: ScServerError): void {
    const pending = this.pendingConnect;
    if (pending === null) return;
    this.pendingConnect = null;
    if (error !== undefined) {
      pending.reject(error);
    } else {
      pending.resolve();
    }
  }

  private teardownCurrentConnection(reason: string, closeCode?: number): void {
    this.sessionToken++;
    this.clearTimers();
    this.lastSocketError = undefined;
    this.detachCurrentSocket({ code: closeCode, reason });
    const closedErr = new ScServerError('TRANSPORT_CLOSED', reason);
    this.rejectAllPendingRequests(closedErr);
    this.settlePendingConnect(closedErr);
  }

  private openSocket(url: string, isReconnect: boolean): void {
    const token = ++this.sessionToken;
    this.lastSocketError = undefined;

    let ws: WebSocketLike;
    try {
      ws = this.options.webSocketFactory(url);
    } catch (err) {
      this.handleAttemptFailure(
        token,
        isReconnect,
        new ScServerError('TRANSPORT_CLOSED', `Failed to open WebSocket for ${url}`, { cause: err }),
      );
      return;
    }

    this.socket = ws;
    let handshakeStarted = false;
    const startHandshake = () => {
      if (token !== this.sessionToken || handshakeStarted) return;
      handshakeStarted = true;
      this.clearConnectTimer();
      void this.runHandshakeProbe(token, isReconnect);
    };

    ws.onopen = startHandshake;
    ws.onmessage = (event: WebSocketMessageEventLike) => {
      if (token !== this.sessionToken) return;
      this.handleMessage(event);
    };
    ws.onerror = (event: unknown) => {
      if (token !== this.sessionToken) return;
      this.lastSocketError = event;
    };
    ws.onclose = (event: WebSocketCloseEventLike) => {
      if (token !== this.sessionToken) return;
      this.handleSocketClose(token, isReconnect, event);
    };

    if (ws.readyState === WS_READY_STATE.OPEN) {
      startHandshake();
    } else if (ws.readyState === WS_READY_STATE.CLOSING || ws.readyState === WS_READY_STATE.CLOSED) {
      this.detachCurrentSocket();
      this.handleAttemptFailure(
        token,
        isReconnect,
        new ScServerError('TRANSPORT_CLOSED', `WebSocket for ${url} is already closed`),
      );
    } else {
      this.connectTimer = this.options.scheduler.setTimeout(() => {
        this.connectTimer = null;
        if (token !== this.sessionToken) return;
        this.detachCurrentSocket({ code: 1000, reason: 'Connect timeout' });
        const timeoutErr = new ScServerError(
          'TRANSPORT_TIMEOUT',
          `WebSocket open to ${url} timed out after ${this.options.connectTimeoutMs}ms`,
        );
        this.handleAttemptFailure(token, isReconnect, timeoutErr);
      }, this.options.connectTimeoutMs);
    }
  }

  private async runHandshakeProbe(token: number, isReconnect: boolean): Promise<void> {
    const maxAttempts = this.options.handshakeMaxAttempts;
    let lastError: ScServerError | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (token !== this.sessionToken || this.socket === null || this.socket.readyState !== WS_READY_STATE.OPEN) {
        return;
      }
      try {
        const response = await this.sendRawRequest<unknown>(
          'keynodes',
          [{ command: 'find', idtf: this.options.handshakeIdtf }],
          this.options.handshakeTimeoutMs,
        );
        if (token !== this.sessionToken) return;
        if (!response.status || response.errors.length > 0) {
          throw new ScServerError('HANDSHAKE_FAILED', 'sc-server rejected handshake probe', {
            action: 'keynodes',
            errors: response.errors,
          });
        }
        this.reconnectAttempt = 0;
        const shouldNotifyConnected = this._status !== 'connected';
        this._status = 'connected';
        this.settlePendingConnect();
        if (shouldNotifyConnected) {
          notifyListeners(this.statusListeners, 'connected');
        }
        return;
      } catch (err) {
        if (token !== this.sessionToken) return;
        lastError =
          err instanceof ScServerError
            ? err
            : new ScServerError('HANDSHAKE_FAILED', err instanceof Error ? err.message : String(err), { cause: err });
        if (lastError.code !== 'TRANSPORT_TIMEOUT' || attempt >= maxAttempts) {
          break;
        }
        const waited = await this.waitHandshakeRetry(token);
        if (!waited) return;
      }
    }

    if (token !== this.sessionToken) return;
    const handshakeErr = new ScServerError(
      'HANDSHAKE_FAILED',
      `sc-server handshake probe failed after ${maxAttempts} attempt(s): ${lastError?.message ?? 'no response'}`,
      { action: 'keynodes', cause: lastError },
    );
    this.detachCurrentSocket({ code: 1002, reason: 'Handshake failed' });
    this.handleAttemptFailure(token, isReconnect, handshakeErr);
  }

  private waitHandshakeRetry(token: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.handshakeDelayTimer !== null) {
        this.options.scheduler.clearTimeout(this.handshakeDelayTimer);
      }
      if (this.handshakeDelayCancel !== null) {
        const prevCancel = this.handshakeDelayCancel;
        this.handshakeDelayCancel = null;
        prevCancel();
      }
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.handshakeDelayCancel = null;
        resolve(ok);
      };
      this.handshakeDelayCancel = () => finish(false);
      this.handshakeDelayTimer = this.options.scheduler.setTimeout(() => {
        this.handshakeDelayTimer = null;
        finish(token === this.sessionToken);
      }, this.options.handshakeRetryDelayMs);
    });
  }

  private handleSocketClose(token: number, isReconnect: boolean, event: WebSocketCloseEventLike): void {
    if (token !== this.sessionToken) return;
    this.detachCurrentSocket();
    const closeErr = buildSocketCloseError(event, this.lastSocketError);
    this.lastSocketError = undefined;
    this.handleAttemptFailure(token, isReconnect || this._status === 'connected', closeErr);
  }

  private handleAttemptFailure(token: number, isReconnect: boolean, error: ScServerError): void {
    if (token !== this.sessionToken) return;
    this.sessionToken++;
    this.clearTimers();
    this.rejectAllPendingRequests(error);
    if (this.manualDisconnect) {
      this.settlePendingConnect(error);
      this.setStatus('disconnected');
      return;
    }
    if (!isReconnect) {
      this.settlePendingConnect(error);
      this.setStatus('error');
      return;
    }
    this.scheduleReconnectOrError();
  }

  private scheduleReconnectOrError(): void {
    if (
      !this.options.autoReconnect ||
      this._endpointUrl === null ||
      this.reconnectAttempt >= this.options.maxReconnectAttempts
    ) {
      this.setStatus('error');
      return;
    }
    const delayMs = computeBackoffDelayMs(
      this.reconnectAttempt,
      this.options.reconnectBaseDelayMs,
      this.options.reconnectMaxDelayMs,
      this.options.reconnectJitterRatio,
      this.options.scheduler.random(),
    );
    const url = this._endpointUrl;
    const scheduledToken = this.sessionToken;
    this.reconnectAttempt++;
    this.setStatus('reconnecting');
    if (scheduledToken !== this.sessionToken || this.manualDisconnect) return;
    this.reconnectTimer = this.options.scheduler.setTimeout(() => {
      this.reconnectTimer = null;
      if (scheduledToken !== this.sessionToken || this.manualDisconnect) return;
      this.openSocket(url, true);
    }, delayMs);
  }

  private sendRawRequest<TPayload>(
    action: ScWireAction,
    payload: unknown,
    timeoutMs: number,
    rawPayloadJson?: string,
  ): Promise<ScRpcResponse<TPayload>> {
    const ws = this.socket;
    if (ws === null || ws.readyState !== WS_READY_STATE.OPEN) {
      return Promise.reject(
        new ScServerError('TRANSPORT_CLOSED', `Cannot send "${action}": socket is not open`, { action }),
      );
    }

    const id = ++this.nextRequestId;
    const frame = encodeOutgoingWireFrame(id, action, payload, rawPayloadJson);

    return new Promise<ScRpcResponse<TPayload>>((resolve, reject) => {
      const timer = this.options.scheduler.setTimeout(() => {
        if (!this.pendingRequests.delete(id)) return;
        reject(
          new ScServerError('TRANSPORT_TIMEOUT', `Request #${id} ("${action}") timed out after ${timeoutMs}ms`, {
            action,
          }),
        );
      }, timeoutMs);

      this.pendingRequests.set(id, {
        action,
        timer,
        resolve: resolve as (response: ScRpcResponse<unknown>) => void,
        reject,
      });

      try {
        ws.send(frame);
      } catch (err) {
        this.options.scheduler.clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(
          new ScServerError('TRANSPORT_CLOSED', `Failed to send request #${id} ("${action}")`, {
            action,
            cause: err,
          }),
        );
      }
    });
  }

  private handleMessage(event: WebSocketMessageEventLike): void {
    const parsed = parseIncomingWireFrame(event);
    if (parsed.kind === 'error') {
      this.options.onProtocolError?.(parsed.error);
      return;
    }
    if (parsed.kind === 'event') {
      notifyListeners(this.eventListeners, parsed.frame);
      return;
    }
    const pending = this.pendingRequests.get(parsed.response.id);
    if (pending === undefined) return;
    this.pendingRequests.delete(parsed.response.id);
    this.options.scheduler.clearTimeout(pending.timer);
    pending.resolve(parsed.response);
  }
}
