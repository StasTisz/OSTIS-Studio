/*
 * Minimal browser WebSocket DI adapter for `src/ostis/` (`WebSocketLike`) and Mixed Content diagnostics.
 * This is the single place in the codebase that constructs a browser `WebSocket`.
 */

import { ScServerError, type WebSocketFactory, type WebSocketLike } from '../ostis/index.ts';

/** Default local `sc-server` WebSocket endpoint (`docker/docker-compose.ostis.yml`). */
export const DEFAULT_OSTIS_WS_URL = 'ws://localhost:8090';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Creates a `WebSocketFactory` backed by the browser's `globalThis.WebSocket`. */
export function createBrowserWebSocketFactory(): WebSocketFactory {
  return (url: string): WebSocketLike => {
    const WebSocketCtor = globalThis.WebSocket;
    if (typeof WebSocketCtor !== 'function') {
      throw new ScServerError('TRANSPORT_CLOSED', 'WebSocket API is unavailable in this environment');
    }
    const ws = new WebSocketCtor(url);
    let onopenHandler: (() => void) | null = null;
    let onmessageHandler: ((event: { readonly data: unknown }) => void) | null = null;
    let onerrorHandler: ((event: unknown) => void) | null = null;
    let oncloseHandler:
      ((event: { readonly code?: number; readonly reason?: string; readonly wasClean?: boolean }) => void) | null =
      null;
    return {
      get readyState(): number {
        return ws.readyState;
      },
      get onopen() {
        return onopenHandler;
      },
      set onopen(handler) {
        onopenHandler = handler;
        ws.onopen = handler === null ? null : () => handler();
      },
      get onmessage() {
        return onmessageHandler;
      },
      set onmessage(handler) {
        onmessageHandler = handler;
        ws.onmessage = handler === null ? null : (ev) => handler({ data: ev.data });
      },
      get onerror() {
        return onerrorHandler;
      },
      set onerror(handler) {
        onerrorHandler = handler;
        ws.onerror = handler === null ? null : (ev) => handler(ev);
      },
      get onclose() {
        return oncloseHandler;
      },
      set onclose(handler) {
        oncloseHandler = handler;
        ws.onclose =
          handler === null ? null : (ev) => handler({ code: ev.code, reason: ev.reason, wasClean: ev.wasClean });
      },
      send(data: string): void {
        ws.send(data);
      },
      close(code?: number, reason?: string): void {
        if (code === undefined) ws.close();
        else if (reason === undefined) ws.close(code);
        else ws.close(code, reason);
      },
    };
  };
}

/** Validates and normalizes a WebSocket endpoint URL (`ws://` or `wss://`). */
export function validateWsEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error('Укажите адрес sc-server (например, ws://localhost:8090)');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Некорректный адрес WebSocket. Пример: ws://localhost:8090');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('Адрес должен начинаться с ws:// или wss://');
  }
  return trimmed;
}

/**
 * Returns an actionable Russian tip when connecting from an `https://` page to a non-localhost `ws://` URL
 * (blocked by browser Mixed Content policy, e.g. on a tablet connecting over LAN).
 */
export function detectMixedContentWarning(
  endpointUrl: string,
  pageProtocol: string = typeof window !== 'undefined' ? window.location.protocol : 'http:',
): string | null {
  if (pageProtocol !== 'https:') return null;
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'ws:') return null;
  if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return (
    'Браузер на HTTPS-странице блокирует незащищённый ws:// к IP в локальной сети. ' +
    'Подключайтесь к ws://localhost:8090 (на планшете используйте adb reverse tcp:8090 tcp:8090) ' +
    'или откройте редактор локально по http://<IP-ПК>:5173.'
  );
}
