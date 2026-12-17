/*
 * Pure ES2023 wire-protocol DTOs, WebSocket DI interfaces, and typed errors for Stage 2 (`src/ostis/`).
 * Compiled under `tsconfig.core.json` without DOM, Node, or `ts-sc-client` runtime dependencies.
 */

import type { ScAddr, ScConnectionStatus } from '../core/ostisBoundary.ts';
import type { ScType } from '../core/scType.ts';

/* ----------------------------------------------------- WebSocket & Scheduler DI */

/** Standard WebSocket `readyState` numeric constants (RFC 6455 / WHATWG). */
export const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

/** Minimal message event shape delivered by a `WebSocketLike` implementation. */
export interface WebSocketMessageEventLike {
  readonly data: unknown;
}

/** Minimal close event shape delivered by a `WebSocketLike` implementation. */
export interface WebSocketCloseEventLike {
  readonly code?: number;
  readonly reason?: string;
  readonly wasClean?: boolean;
}

/** Platform-agnostic WebSocket contract injectable in browsers, WebViews, and headless Node tests. */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Factory constructing a `WebSocketLike` connection for an `sc-server` endpoint URL. */
export type WebSocketFactory = (url: string) => WebSocketLike;

/** Opaque handle returned by `OstisScheduler.setTimeout`. */
export type OstisTimerHandle = unknown;

/** Injectable timer, clock, and randomness provider for pure ES2023 transport control. */
export interface OstisScheduler {
  setTimeout(callback: () => void, delayMs: number): OstisTimerHandle;
  clearTimeout(handle: OstisTimerHandle): void;
  now(): number;
  random(): number;
}

/* ----------------------------------------------------- Wire Protocol Actions & Envelopes */

/**
 * The 9 working `sc-server@0.10.2+` JSON-RPC wire actions.
 * Broken/special server commands (`connection_info`, `healthcheck`) are intentionally excluded.
 */
export type ScWireAction =
  | 'check_elements'
  | 'create_elements'
  | 'create_elements_by_scs'
  | 'delete_elements'
  | 'content'
  | 'keynodes'
  | 'search_template'
  | 'generate_template'
  | 'events';

/** Outgoing JSON-RPC request frame sent over `sc-server` WebSocket. */
export interface ScWireRequest<TPayload = unknown> {
  readonly id: number;
  readonly type: ScWireAction;
  readonly payload: TPayload;
}

/** Normalized per-item or top-level error record parsed from an `sc-server` response. */
export interface ScWireErrorItem {
  readonly ref?: number;
  readonly message: string;
}

/** Normalized JSON-RPC response envelope (`status`/`event` coerced from `0|1` integers to booleans). */
export interface ScRpcResponse<TPayload = unknown> {
  readonly id: number;
  readonly status: boolean;
  readonly event: boolean;
  readonly payload: TPayload;
  readonly errors: readonly ScWireErrorItem[];
}

/** Server-pushed `ScEvent` notification frame (`event: 1 | true`). */
export interface ScWireEventFrame {
  readonly eventId: number;
  readonly subscribedAddr: ScAddr;
  readonly connectorAddr: ScAddr;
  readonly otherAddr: ScAddr;
}

/** Listener notified on every incoming `ScEvent` push frame. */
export type ScWireEventListener = (frame: ScWireEventFrame) => void;

/* ----------------------------------------------------- Link Content DTOs */

/** Numeric link content type codes matching `ts-sc-client` `ScLinkContentType`. */
export const SC_LINK_CONTENT_TYPE = {
  Int: 0,
  Float: 1,
  String: 2,
  Binary: 3,
} as const;

/** Numeric `content_type` code sent in `create_elements` for `sc-link` items. */
export type ScLinkContentTypeCode = (typeof SC_LINK_CONTENT_TYPE)[keyof typeof SC_LINK_CONTENT_TYPE];

/** String content type names used in `content` (`set`/`get`) wire commands. */
export type ScLinkContentKind = 'int' | 'float' | 'string' | 'binary';

/** Link content record returned by `content: get`. */
export interface ScLinkContentValue {
  readonly type: ScLinkContentKind;
  readonly value: string | number;
}

/** Input item for `content: set`. */
export interface ScSetLinkContentItem {
  readonly addr: ScAddr;
  readonly type: ScLinkContentKind;
  readonly data: string | number;
}

/** Per-item outcome for partial-error-tolerant batch `content` operations. */
export type ScBatchItemOutcome<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/* ----------------------------------------------------- Construction & SCs DTOs */

/** Connector endpoint reference inside a `create_elements` batch (`ref` must precede current index). */
export type ScConnectorEndpointRef =
  { readonly type: 'addr'; readonly value: ScAddr } | { readonly type: 'ref'; readonly value: number };

/** Node creation item for `create_elements`. */
export interface ScCreateNodeItem {
  readonly el: 'node';
  readonly type: number | ScType;
}

/** Link creation item for `create_elements`. */
export interface ScCreateLinkItem {
  readonly el: 'link';
  readonly type: number | ScType;
  readonly content: string | number;
  readonly contentType: ScLinkContentKind | ScLinkContentTypeCode;
}

/** Connector creation item for `create_elements`. */
export interface ScCreateConnectorItem {
  readonly el: 'edge';
  readonly type: number | ScType;
  readonly src: ScConnectorEndpointRef;
  readonly trg: ScConnectorEndpointRef;
}

/** Single construction command in a `create_elements` batch. */
export type ScConstructionItem = ScCreateNodeItem | ScCreateLinkItem | ScCreateConnectorItem;

/** Input item for `create_elements_by_scs`. */
export type ScCreateByScsItem =
  | string
  | {
      readonly scs: string;
      readonly outputStructure?: ScAddr;
    };

/* ----------------------------------------------------- Keynodes DTOs */

/** Read-only keynode lookup request (`command: "find"`). */
export interface ScFindKeynodeRequest {
  readonly command: 'find';
  readonly idtf: string;
}

/** Mutating keynode lookup-or-create request (`command: "resolve"`). */
export interface ScResolveKeynodeRequest {
  readonly command: 'resolve';
  readonly idtf: string;
  readonly elType: number | ScType;
}

/** Single item in a `keynodes` batch request. */
export type ScKeynodeRequest = ScFindKeynodeRequest | ScResolveKeynodeRequest;

/** Explicit keynode resolution descriptor for `KeynodeCache.resolveKeynodes`. */
export interface KeynodeResolveSpec {
  readonly idtf: string;
  readonly elType: number | ScType;
}

/* ----------------------------------------------------- Template DTOs */

/** Single element slot inside a programmatic `ScTemplate` triple. */
export type ScTemplateTripleItem =
  | { readonly type: 'addr'; readonly value: ScAddr; readonly alias?: string }
  | { readonly type: 'type'; readonly value: number | ScType; readonly alias?: string }
  | { readonly type: 'alias'; readonly value: string; readonly alias?: string };

/** Ordered `[source, connector, target]` triple in a programmatic template. */
export type ScTemplateTriple = readonly [ScTemplateTripleItem, ScTemplateTripleItem, ScTemplateTripleItem];

/** Discriminated template descriptor for `search_template` and `generate_template`. */
export type ScTemplateInput =
  | { readonly kind: 'triples'; readonly triples: readonly ScTemplateTriple[] }
  | { readonly kind: 'addr'; readonly addr: ScAddr }
  | { readonly kind: 'idtf'; readonly idtf: string }
  | { readonly kind: 'scs'; readonly scs: string };

/** Template substitution parameters keyed by alias name. */
export type ScTemplateParams = Readonly<Record<string, ScAddr | string>>;

/** Single matched or generated template instantiation with alias index map. */
export interface ScTemplateMatch {
  readonly aliases: Readonly<Record<string, number>>;
  readonly addrs: readonly ScAddr[];
}

/* ----------------------------------------------------- Event Subscription DTOs */

/** Canonical OSTIS 0.10 `sc_event_*` wire type identifiers (matches `standards/keynodes.lock.json`). */
export const SC_EVENT_TYPE = {
  AfterGenerateConnector: 'sc_event_after_generate_connector',
  AfterGenerateOutgoingArc: 'sc_event_after_generate_outgoing_arc',
  AfterGenerateIncomingArc: 'sc_event_after_generate_incoming_arc',
  AfterGenerateEdge: 'sc_event_after_generate_edge',
  BeforeEraseConnector: 'sc_event_before_erase_connector',
  BeforeEraseOutgoingArc: 'sc_event_before_erase_outgoing_arc',
  BeforeEraseIncomingArc: 'sc_event_before_erase_incoming_arc',
  BeforeEraseEdge: 'sc_event_before_erase_edge',
  BeforeEraseElement: 'sc_event_before_erase_element',
  BeforeChangeLinkContent: 'sc_event_before_change_link_content',
} as const;

/** Valid elementary `ScEvent` subscription type accepted by `sc-server`. */
export type ScEventType = (typeof SC_EVENT_TYPE)[keyof typeof SC_EVENT_TYPE];

/** Single event subscription descriptor for `events: { create }`. */
export interface ScEventCreateSpec {
  readonly type: ScEventType;
  readonly addr: ScAddr;
}

/** True when `eventId` is a valid `sc-server` subscription identifier (`0` is valid!). */
export function isValidScEventId(eventId: number): boolean {
  return Number.isInteger(eventId) && eventId >= 0;
}

/* ----------------------------------------------------- Config & Errors */

/** Configuration for `WsTransport`. */
export interface WsTransportOptions {
  readonly webSocketFactory: WebSocketFactory;
  /** Default per-request RPC timeout in ms (default `10_000`). */
  readonly requestTimeoutMs?: number;
  /** Maximum time to wait for WebSocket `onopen` before aborting a stuck `CONNECTING` socket (default `10_000`). */
  readonly connectTimeoutMs?: number;
  /** Timeout for each post-`onopen` handshake probe attempt in ms (default `1_000`). */
  readonly handshakeTimeoutMs?: number;
  /** Maximum post-`onopen` handshake probe attempts before failing (default `3`). */
  readonly handshakeMaxAttempts?: number;
  /** Delay between handshake probe retries in ms (default `150`). */
  readonly handshakeRetryDelayMs?: number;
  /** Read-only keynode identifier probed during handshake (default `'nrel_main_idtf'`). */
  readonly handshakeIdtf?: string;
  /** Automatically reconnect after an unexpected drop once connected (default `true`). */
  readonly autoReconnect?: boolean;
  /** Initial exponential backoff delay in ms (default `1_000`). */
  readonly reconnectBaseDelayMs?: number;
  /** Maximum exponential backoff delay in ms (default `15_000`). */
  readonly reconnectMaxDelayMs?: number;
  /** Symmetric jitter ratio applied to backoff delay, in `[0, 1]` (default `0.2`). */
  readonly reconnectJitterRatio?: number;
  /** Maximum consecutive reconnect attempts before transitioning to `'error'` (default `Infinity`). */
  readonly maxReconnectAttempts?: number;
  /** Optional custom timer/clock/random scheduler (defaults to global timers). */
  readonly scheduler?: OstisScheduler;
  /** Optional sink for non-fatal malformed incoming wire frames. */
  readonly onProtocolError?: (error: ScServerError) => void;
}

/** Per-call options for `WsTransport.sendRequest` and `ScProtocolClient` methods. */
export interface ScRpcCallOptions {
  readonly timeoutMs?: number;
}

/** Error classification codes emitted by `src/ostis/`. */
export type ScErrorCode =
  'TRANSPORT_CLOSED' | 'TRANSPORT_TIMEOUT' | 'HANDSHAKE_FAILED' | 'PROTOCOL_ERROR' | 'RPC_ERROR' | 'VALIDATION_ERROR';

/** Typed error raised by `WsTransport`, `ScProtocolClient`, and `KeynodeCache`. */
export class ScServerError extends Error {
  readonly code: ScErrorCode;
  readonly action?: ScWireAction;
  readonly errors: readonly ScWireErrorItem[];
  override readonly cause?: unknown;

  constructor(
    code: ScErrorCode,
    message: string,
    options?: {
      readonly action?: ScWireAction;
      readonly errors?: readonly ScWireErrorItem[];
      readonly cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'ScServerError';
    this.code = code;
    this.action = options?.action;
    this.errors = options?.errors ?? [];
    this.cause = options?.cause;
  }
}

/** Narrow transport contract consumed by `ScProtocolClient`. */
export interface ScRpcTransport {
  readonly status: ScConnectionStatus;
  sendRequest<TPayload = unknown>(
    action: ScWireAction,
    payload: unknown,
    options?: ScRpcCallOptions & { readonly rawPayloadJson?: string },
  ): Promise<ScRpcResponse<TPayload>>;
  subscribeEvent(listener: ScWireEventListener): () => void;
}
