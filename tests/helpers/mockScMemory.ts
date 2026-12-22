/*
 * High-fidelity in-memory `sc-machine@0.10.2` simulator for Phase 2.2 Pull/Push tests.
 * Faithfully replicates:
 * - `PrepareType` / `UpConstType()` trap (`Var*` template slots skip variable elements!)
 * - Strict `create_elements` `ref < index` validation and link content typing
 * - Recursive cascade-erase of incident connectors on `delete_elements`
 * - `nrel_system_identifier` lookup for `keynodes: find` / `resolve`
 * - `content: get` returning `"string"` for `"binary"` links (exact `0.10.2` quirk)
 * - Optional fault injection for rollback and substring-search fallback tests
 */

import type { ScAddr } from '../../src/core/ostisBoundary.ts';
import { SC_TYPE_CONST, SC_TYPE_VAR, ScType } from '../../src/core/scType.ts';
import type { ScGraphPullPort } from '../../src/ostis/graphPuller.ts';
import type { ScGraphPushPort } from '../../src/ostis/graphPusher.ts';
import type { ScKeynodeQueryPort } from '../../src/ostis/keynodeCache.ts';
import {
  SC_EVENT_TYPE,
  SC_LINK_CONTENT_TYPE,
  ScServerError,
  WS_READY_STATE,
  type ScBatchItemOutcome,
  type ScConstructionItem,
  type ScKeynodeRequest,
  type ScLinkContentKind,
  type ScLinkContentValue,
  type ScSetLinkContentItem,
  type ScTemplateInput,
  type ScTemplateMatch,
  type ScTemplateTriple,
  type ScTemplateTripleItem,
  type WebSocketFactory,
} from '../../src/ostis/types.ts';
import { toLinkContentTypeCode, unwrapScTypeBits } from '../../src/ostis/wireCodec.ts';
import {
  assertFloat32Value,
  assertInt32Value,
  assertScAddr,
  assertSearchNumericValue,
  isValidWireSystemIdtf,
} from '../../src/ostis/wireValidation.ts';
import { MockWebSocket, type CapturedWireFrame, type FakeScheduler } from './mockScSocket.ts';

interface StoredElement {
  readonly addr: ScAddr;
  readonly type: ScType;
  readonly src?: ScAddr;
  readonly trg?: ScAddr;
  contentType?: 'int' | 'float' | 'string';
  contentValue?: string | number;
}

/** Replicates `sc-machine/sc_template_search.cpp:580` `PrepareType -> UpConstType()`. */
function upConstType(bits: number): number {
  if ((bits & SC_TYPE_VAR) !== 0) {
    return (bits & ~SC_TYPE_VAR) | SC_TYPE_CONST;
  }
  return bits;
}

/** Checks whether element `actual` satisfies template `required` bitmask (after `UpConstType`). */
function matchesTemplateType(actualBits: number, requiredBits: number): boolean {
  const effective = upConstType(requiredBits);
  if (effective === 0) return true;
  return (actualBits & effective) === effective;
}

/**
 * In-memory `sc-machine@0.10.2` protocol simulator implementing pull, push, and keynode ports.
 */
export class MockScMemory implements ScGraphPullPort, ScGraphPushPort, ScKeynodeQueryPort {
  private nextAddr = 1;
  private nextEventId = 0;
  private readonly freeAddrs: ScAddr[] = [];
  private readonly elements = new Map<ScAddr, StoredElement>();
  readonly activeEvents = new Map<
    number,
    { readonly type: string; readonly addr: ScAddr; readonly socket?: MockWebSocket }
  >();
  private readonly attachedSockets = new Set<MockWebSocket>();

  /** Controls whether server-pushed `ScEvent` frames arrive before/after RPC replies or manually. */
  eventDeliveryMode: 'before-response' | 'after-response' | 'manual' = 'after-response';
  readonly queuedServerEventFrames: Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> =
    [];
  /** Optional hook invoked during `handleWireFrame` right before replying (to inject parallel agent mutations). */
  onBeforeWireReply?: (frame: CapturedWireFrame, socket: MockWebSocket) => void;

  readonly rpcCounts = {
    checkElements: 0,
    createElements: 0,
    deleteElements: 0,
    setLinkContents: 0,
    getLinkContentsSettled: 0,
    searchLinksByContents: 0,
    searchLinksByContentSubstrings: 0,
    queryKeynodes: 0,
    searchByTemplate: 0,
  };

  /** Optional fault-injection knobs for testing error paths and rollbacks. */
  disableSubstringSearch = false;
  failNextSetLinkContentsError: Error | null = null;
  failNextCreateElementsError: Error | null = null;
  failNextDeleteElementsError: Error | null = null;
  readonly unreadableLinkAddrs = new Set<ScAddr>();

  constructor() {
    this.bootstrapCoreKeynodes();
  }

  private bootstrapCoreKeynodes(): void {
    // Bootstrap core system keynodes matching live `ostis/sc-machine:0.10.2`.
    const nrelSys = this.allocElement(ScType.ConstNodeNonRole);
    this.attachSystemIdtfInternal(nrelSys, 'nrel_system_identifier', nrelSys);
    this.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
    this.seedKeynode('nrel_format', ScType.ConstNodeNonRole);
    this.seedKeynode('nrel_inclusion', ScType.ConstNodeNonRole);
    this.seedKeynode('lang_ru', ScType.ConstNodeClass);
    this.seedKeynode('lang_en', ScType.ConstNodeClass);
    this.seedKeynode('action', ScType.ConstNodeClass);
  }

  /** Attaches a `MockWebSocket` to this `MockScMemory` wire server. */
  attachSocket(socket: MockWebSocket): void {
    this.attachedSockets.add(socket);
    socket.onSend = (_raw, frame, sock) => {
      this.handleWireFrame(frame, sock);
    };
  }

  /** Creates a `WebSocketFactory` producing `MockWebSocket` instances wired to this `MockScMemory`. */
  createWebSocketFactory(options?: {
    readonly autoOpen?: boolean;
    readonly onSocket?: (socket: MockWebSocket) => void;
  }): WebSocketFactory {
    const autoOpen = options?.autoOpen !== false;
    return (url: string) => {
      const ws = new MockWebSocket(url);
      this.attachSocket(ws);
      options?.onSocket?.(ws);
      if (autoOpen) {
        queueMicrotask(() => {
          if (ws.readyState === WS_READY_STATE.CONNECTING) {
            ws.simulateOpen();
          }
        });
      }
      return ws;
    };
  }

  /** Flushes all buffered server `ScEvent` frames when `eventDeliveryMode === 'manual'`. */
  flushQueuedServerEvents(): number {
    const batch = this.queuedServerEventFrames.splice(0, this.queuedServerEventFrames.length);
    let delivered = 0;
    for (const item of batch) {
      if (item.socket.readyState === WS_READY_STATE.OPEN) {
        item.socket.simulateJsonMessage(item.frame);
        delivered++;
      }
    }
    return delivered;
  }

  /** Simulates a transient network drop on all open attached sockets WITHOUT restarting `sc-memory`. */
  simulateNetworkDrop(code = 1006, reason = 'Simulated network drop'): void {
    for (const sock of [...this.attachedSockets]) {
      if (sock.readyState === WS_READY_STATE.OPEN || sock.readyState === WS_READY_STATE.CONNECTING) {
        sock.simulateRemoteClose(code, reason);
      }
    }
  }

  /**
   * Simulates a full `docker restart` of `sc-machine:0.10.2`:
   * wipes all elements/subscriptions/free-list, re-seeds core keynodes (with the SAME built-in
   * addresses, mirroring real `docker restart` where only the ephemeral `sessionMarker` vanishes!),
   * and closes all connected sockets with code `1006`.
   */
  simulateServerRestart(): void {
    this.elements.clear();
    this.freeAddrs.length = 0;
    this.activeEvents.clear();
    this.queuedServerEventFrames.length = 0;
    this.nextAddr = 1;
    this.nextEventId = 0;
    this.bootstrapCoreKeynodes();
    this.simulateNetworkDrop(1006, 'Simulated sc-server restart');
  }

  /** External-agent helper: creates a connector and dispatches matching `AfterGenerate*` `ScEvent` frames. */
  emitExternalCreateEdge(type: ScType, src: ScAddr, trg: ScAddr): ScAddr {
    const addr = this.seedEdge(type, src, trg);
    const frames = this.collectAfterGenerateFrames(addr, type, src, trg);
    this.dispatchEventFrames(frames);
    return addr;
  }

  /**
   * External-agent helper: emits `BeforeChangeLinkContent` BEFORE committing the new value
   * (optionally deferring commit by `deferCommitMs` on `scheduler` to prove micro-batching handles
   * real `sc-server@0.10.2` `BeforeChangeLinkContent` timing!).
   */
  emitExternalSetLinkContent(
    addr: ScAddr,
    value: string | number,
    kind: ScLinkContentKind = 'string',
    options?: { readonly deferCommitMs?: number; readonly scheduler?: FakeScheduler },
  ): void {
    const el = this.elements.get(addr);
    if (el === undefined || !el.type.isLink()) {
      throw new Error(`emitExternalSetLinkContent: addr ${addr} is not a live link`);
    }
    const frames = this.collectSingleAddrEventFrames(SC_EVENT_TYPE.BeforeChangeLinkContent, addr);
    this.dispatchEventFrames(frames);
    const commit = () => {
      const live = this.elements.get(addr);
      if (live !== undefined) {
        live.contentType = kind === 'binary' ? 'string' : kind;
        live.contentValue = value;
      }
    };
    if (options?.deferCommitMs !== undefined && options.deferCommitMs > 0 && options.scheduler !== undefined) {
      options.scheduler.setTimeout(commit, options.deferCommitMs);
    } else {
      commit();
    }
  }

  /** External-agent helper: cascade-erases `addrs` and emits `BeforeErase*` + `BeforeEraseElement` frames. */
  emitExternalDelete(addrs: readonly ScAddr[]): void {
    const frames = this.deleteElementsSyncWithEvents(addrs);
    this.dispatchEventFrames(frames);
  }

  /** Number of live elements currently in simulated `sc-memory`. */
  get size(): number {
    return this.elements.size;
  }

  /** Returns `true` if `addr` currently exists in simulated `sc-memory`. */
  has(addr: ScAddr): boolean {
    return this.elements.has(addr);
  }

  /** Returns stored element type (`ScType.Unknown` if absent). */
  getType(addr: ScAddr): ScType {
    return this.elements.get(addr)?.type ?? ScType.Unknown;
  }

  /** Returns all live element addresses. */
  allAddrs(): ScAddr[] {
    return [...this.elements.keys()];
  }

  /** Seeds a named keynode synchronously in test setup. */
  seedKeynode(idtf: string, type: ScType = ScType.ConstNode): ScAddr {
    const existing = this.findBySystemIdtfSync(idtf);
    if (existing > 0) return existing;
    const addr = this.allocElement(type);
    const nrelSys = this.findBySystemIdtfSync('nrel_system_identifier');
    if (nrelSys > 0) this.attachSystemIdtfInternal(addr, idtf, nrelSys);
    return addr;
  }

  /** Seeds a node/link/edge synchronously in test setup. */
  seedNode(type: ScType): ScAddr {
    return this.allocElement(type);
  }

  seedLink(type: ScType, value: string | number, kind: ScLinkContentKind = 'string'): ScAddr {
    const addr = this.allocElement(type);
    const el = this.elements.get(addr)!;
    el.contentType = kind === 'binary' ? 'string' : kind;
    el.contentValue = value;
    return addr;
  }

  seedEdge(type: ScType, src: ScAddr, trg: ScAddr): ScAddr {
    if (!this.elements.has(src) || !this.elements.has(trg)) {
      throw new Error(`seedEdge: missing endpoint (${src} -> ${trg})`);
    }
    return this.allocElement(type, src, trg);
  }

  seedMainIdtf(
    targetAddr: ScAddr,
    langIdtf: string,
    text: string,
  ): {
    linkAddr: ScAddr;
    commonArcAddr: ScAddr;
    nrelArcAddr: ScAddr;
    langArcAddr: ScAddr;
  } {
    const nrelMain = this.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
    const langAddr = this.seedKeynode(langIdtf, ScType.ConstNodeClass);
    const linkAddr = this.seedLink(ScType.ConstNodeLink, text, 'string');
    const commonArcAddr = this.seedEdge(ScType.ConstCommonArc, targetAddr, linkAddr);
    const nrelArcAddr = this.seedEdge(ScType.ConstPermPosArc, nrelMain, commonArcAddr);
    const langArcAddr = this.seedEdge(ScType.ConstPermPosArc, langAddr, linkAddr);
    return { linkAddr, commonArcAddr, nrelArcAddr, langArcAddr };
  }

  /* ----------------------------------------------------- Protocol Port Methods */

  /**
   * Simulates `ScProtocolClient.checkElements` (which bisects raw `InvalidParams` into `ScType.Unknown`).
   * For raw `sc-server@0.10.2` wire-level `InvalidParams` behavior, see `handleWireFrame` below.
   */
  async checkElements(addrs: readonly ScAddr[]): Promise<ScType[]> {
    this.rpcCounts.checkElements++;
    for (let i = 0; i < addrs.length; i++) {
      assertScAddr(addrs[i]!, `Mock check_elements[${i}]`, 'check_elements', true);
    }
    return addrs.map((addr) => (addr === 0 ? ScType.Unknown : (this.elements.get(addr)?.type ?? ScType.Unknown)));
  }

  /**
   * Simulates raw `sc-server@0.10.2` wire frames faithfully (including non-atomic `events.create` leaks,
   * unattributed `content` crashes with prefix mutation, `InvalidParams` on deleted `check_elements`,
   * `InvalidParams` on invalid `keynodes` system identifiers, `create_elements`, `delete_elements`,
   * `search_template`, and multi-threaded `ScEvent` emission before/after RPC replies).
   */
  handleWireFrame(frame: CapturedWireFrame, socket: MockWebSocket): void {
    const reply = (
      status: 0 | 1,
      payload: unknown,
      errors: unknown = [],
      emittedEvents: readonly { readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }[] = [],
    ): void => {
      if (emittedEvents.length > 0 && this.eventDeliveryMode === 'before-response') {
        this.dispatchEventFrames(emittedEvents);
      }
      this.onBeforeWireReply?.(frame, socket);
      if (socket.readyState === WS_READY_STATE.OPEN) {
        socket.simulateJsonMessage({ id: frame.id, status, event: 0, payload, errors });
      }
      if (emittedEvents.length > 0 && this.eventDeliveryMode !== 'before-response') {
        this.dispatchEventFrames(emittedEvents);
      }
    };
    if (frame.type === 'check_elements') {
      const addrs = frame.payload as number[];
      const out: number[] = [];
      for (const addr of addrs) {
        if (addr === 0) {
          out.push(0);
          continue;
        }
        const el = this.elements.get(addr);
        if (el === undefined) {
          reply(0, null, 'InvalidParams: Specified sc-element sc-address is invalid to get sc-type.\nLine:477');
          return;
        }
        out.push(el.type.value);
      }
      reply(1, out);
      return;
    }
    if (frame.type === 'create_elements') {
      if (this.failNextCreateElementsError !== null) {
        const err = this.failNextCreateElementsError;
        this.failNextCreateElementsError = null;
        reply(0, null, err.message);
        return;
      }
      const rawItems = frame.payload as Array<Record<string, unknown>>;
      const created: ScAddr[] = [];
      const emitted: Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> = [];
      for (let i = 0; i < rawItems.length; i++) {
        const item = rawItems[i]!;
        const scType = new ScType(Number(item['type']));
        if (item['el'] === 'node') {
          created.push(this.allocElement(scType));
        } else if (item['el'] === 'link') {
          const addr = this.allocElement(scType);
          const stored = this.elements.get(addr)!;
          const content = item['content'] as string | number;
          const ct = item['content_type'];
          stored.contentType =
            typeof content === 'number'
              ? ct === SC_LINK_CONTENT_TYPE.Int || Number.isInteger(content)
                ? 'int'
                : 'float'
              : 'string';
          stored.contentValue = content;
          created.push(addr);
        } else if (item['el'] === 'edge') {
          const srcSpec = item['src'] as { type: 'addr' | 'ref'; value: number };
          const trgSpec = item['trg'] as { type: 'addr' | 'ref'; value: number };
          const src = srcSpec.type === 'ref' ? created[srcSpec.value]! : srcSpec.value;
          const trg = trgSpec.type === 'ref' ? created[trgSpec.value]! : trgSpec.value;
          if (!this.elements.has(src) || !this.elements.has(trg)) {
            reply(0, null, `InvalidParams: Missing endpoint (${src} -> ${trg})`);
            return;
          }
          const addr = this.allocElement(scType, src, trg);
          created.push(addr);
          emitted.push(...this.collectAfterGenerateFrames(addr, scType, src, trg));
        }
      }
      reply(1, created, [], emitted);
      return;
    }
    if (frame.type === 'delete_elements') {
      if (this.failNextDeleteElementsError !== null) {
        const err = this.failNextDeleteElementsError;
        this.failNextDeleteElementsError = null;
        reply(0, null, err.message);
        return;
      }
      const addrs = frame.payload as number[];
      const emitted = this.deleteElementsSyncWithEvents(addrs);
      reply(1, true, [], emitted);
      return;
    }
    if (frame.type === 'content') {
      const items = frame.payload as Array<{ command: string; addr?: number; type?: string; data?: string | number }>;
      if (items[0]?.command === 'get') {
        const out: Array<{ type: string; value: string | number }> = [];
        for (const item of items) {
          const el = this.elements.get(item.addr!);
          if (el === undefined || !el.type.isLink() || this.unreadableLinkAddrs.has(el.addr)) {
            reply(0, null, 'InvalidParams: Specified sc-element is not a link.\nLine:706');
            return;
          }
          out.push({ type: el.contentType ?? 'string', value: el.contentValue ?? '' });
        }
        reply(1, out);
        return;
      }
      if (items[0]?.command === 'set') {
        if (this.failNextSetLinkContentsError !== null) {
          const err = this.failNextSetLinkContentsError;
          this.failNextSetLinkContentsError = null;
          reply(0, null, err.message);
          return;
        }
        const out: number[] = [];
        const emitted: Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> = [];
        for (const item of items) {
          const el = this.elements.get(item.addr!);
          if (el === undefined || !el.type.isLink()) {
            reply(0, null, 'InvalidParams: Specified sc-element is not a link.\nLine:666', emitted);
            return;
          }
          emitted.push(...this.collectSingleAddrEventFrames(SC_EVENT_TYPE.BeforeChangeLinkContent, el.addr));
          el.contentType = item.type === 'binary' ? 'string' : (item.type as 'int' | 'float' | 'string');
          el.contentValue = item.data;
          out.push(1);
        }
        reply(1, out, [], emitted);
        return;
      }
      if (items[0]?.command === 'find') {
        const out = items.map((item) => {
          const hits: ScAddr[] = [];
          for (const el of this.elements.values()) {
            if (el.type.isLink() && el.contentValue === item.data) hits.push(el.addr);
          }
          return hits;
        });
        reply(1, out);
        return;
      }
      if (items[0]?.command === 'find_links_by_substr') {
        if (this.disableSubstringSearch) {
          reply(0, null, 'search_by_substring is disabled');
          return;
        }
        const out = items.map((item) => {
          const sub = String(item.data ?? '');
          const hits: ScAddr[] = [];
          for (const el of this.elements.values()) {
            if (el.type.isLink() && typeof el.contentValue === 'string' && el.contentValue.includes(sub)) {
              hits.push(el.addr);
            }
          }
          return hits;
        });
        reply(1, out);
        return;
      }
    }
    if (frame.type === 'keynodes') {
      const reqs = frame.payload as Array<{ command: string; idtf: string; elType?: number }>;
      const out: number[] = [];
      for (const req of reqs) {
        if (!isValidWireSystemIdtf(req.idtf)) {
          reply(0, null, 'InvalidParams: Specified system identifier is invalid.\nLine:1191');
          return;
        }
        const existing = this.findBySystemIdtfSync(req.idtf);
        if (existing > 0) out.push(existing);
        else if (req.command === 'find') out.push(0);
        else out.push(this.seedKeynode(req.idtf, new ScType(req.elType!)));
      }
      reply(1, out);
      return;
    }
    if (frame.type === 'search_template') {
      const raw = frame.payload as { templ?: unknown };
      const input: ScTemplateInput | null = Array.isArray(raw.templ)
        ? {
            kind: 'triples',
            triples: (
              raw.templ as Array<Array<{ type: 'addr' | 'type' | 'alias'; value: unknown; alias?: string }>>
            ).map(
              (row) =>
                row.map((item) => ({
                  type: item.type,
                  value: item.value,
                  alias: item.alias,
                })) as unknown as ScTemplateTriple,
            ),
          }
        : typeof raw.templ === 'string'
          ? { kind: 'scs', scs: raw.templ }
          : null;
      if (input === null) {
        reply(1, { aliases: {}, addrs: [] });
        return;
      }
      void this.searchByTemplate(input).then(
        (matches) => {
          const aliases = matches[0]?.aliases ?? {};
          const addrs = matches.map((m) => [...m.addrs]);
          reply(1, { aliases, addrs });
        },
        (err: unknown) => {
          reply(0, null, err instanceof Error ? err.message : String(err));
        },
      );
      return;
    }
    if (frame.type === 'events') {
      const req = frame.payload as { create?: Array<{ type: string; addr: number }>; delete?: number[] };
      if (req.create) {
        const created: number[] = [];
        for (const spec of req.create) {
          if (!this.elements.has(spec.addr)) {
            reply(0, null, 'InvalidParams: Specified sc-element sc-address is invalid.\nLine:174');
            return;
          }
          const id = this.nextEventId++;
          this.activeEvents.set(id, { type: spec.type, addr: spec.addr, socket });
          created.push(id);
        }
        reply(1, created);
        return;
      }
      if (req.delete) {
        for (const id of req.delete) this.activeEvents.delete(id);
        reply(1, req.delete);
      }
    }
  }

  async createElements(items: readonly ScConstructionItem[]): Promise<ScAddr[]> {
    this.rpcCounts.createElements++;
    if (this.failNextCreateElementsError !== null) {
      const err = this.failNextCreateElementsError;
      this.failNextCreateElementsError = null;
      throw err;
    }

    const created: ScAddr[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const bits = unwrapScTypeBits(item.type);
      const scType = new ScType(bits);

      if (item.el === 'node') {
        if (!scType.isNode() || scType.isLink()) {
          throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: expected non-link node`);
        }
        created.push(this.allocElement(scType));
        continue;
      }

      if (item.el === 'link') {
        if (!scType.isLink()) {
          throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: expected link`);
        }
        const code = toLinkContentTypeCode(item.contentType);
        if (code === SC_LINK_CONTENT_TYPE.Int) {
          assertInt32Value(item.content as number, `Mock create_elements[${i}]`, 'create_elements');
        } else if (code === SC_LINK_CONTENT_TYPE.Float) {
          assertFloat32Value(item.content as number, `Mock create_elements[${i}]`, 'create_elements');
        }
        const addr = this.allocElement(scType);
        const el = this.elements.get(addr)!;
        el.contentType =
          code === SC_LINK_CONTENT_TYPE.Int ? 'int' : code === SC_LINK_CONTENT_TYPE.Float ? 'float' : 'string';
        el.contentValue = item.content;
        created.push(addr);
        continue;
      }

      if (!scType.isConnector()) {
        throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: expected connector`);
      }
      const resolveEnd = (ref: { readonly type: 'addr' | 'ref'; readonly value: number }): ScAddr => {
        if (ref.type === 'ref') {
          if (!Number.isInteger(ref.value) || ref.value < 0 || ref.value >= i) {
            throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: invalid ref ${ref.value}`);
          }
          return created[ref.value]!;
        }
        assertScAddr(ref.value, `Mock create_elements[${i}] endpoint addr`, 'create_elements', false);
        if (!this.elements.has(ref.value)) {
          throw new ScServerError('RPC_ERROR', `Mock create_elements[${i}]: endpoint addr ${ref.value} does not exist`);
        }
        return ref.value;
      };
      const src = resolveEnd(item.src);
      const trg = resolveEnd(item.trg);
      created.push(this.allocElement(scType, src, trg));
    }

    return created;
  }

  async deleteElements(addrs: readonly ScAddr[]): Promise<boolean> {
    this.rpcCounts.deleteElements++;
    for (let i = 0; i < addrs.length; i++) {
      assertScAddr(addrs[i]!, `Mock delete_elements[${i}]`, 'delete_elements', true);
    }
    if (this.failNextDeleteElementsError !== null) {
      const err = this.failNextDeleteElementsError;
      this.failNextDeleteElementsError = null;
      throw err;
    }

    // Cascade-erase incident connectors recursively, matching `sc-memory` semantics,
    // and recycle freed `ScAddr`s via LIFO free-list just like `ostis/sc-machine:0.10.2`.
    const queue = [...addrs];
    while (queue.length > 0) {
      const target = queue.shift()!;
      if (!this.elements.has(target)) continue;
      this.elements.delete(target);
      for (const [eventId, sub] of [...this.activeEvents]) {
        if (sub.addr === target) this.activeEvents.delete(eventId);
      }
      this.freeAddrs.push(target);
      for (const el of this.elements.values()) {
        if (el.src === target || el.trg === target) {
          queue.push(el.addr);
        }
      }
    }
    return true;
  }

  async setLinkContents(items: readonly ScSetLinkContentItem[]): Promise<boolean[]> {
    this.rpcCounts.setLinkContents++;
    if (this.failNextSetLinkContentsError !== null) {
      const err = this.failNextSetLinkContentsError;
      this.failNextSetLinkContentsError = null;
      throw err;
    }
    return items.map((item, idx) => {
      assertScAddr(item.addr, `Mock content[set][${idx}].addr`, 'content', false);
      if (item.type === 'int') assertInt32Value(item.data as number, `Mock content[set][${idx}]`, 'content');
      if (item.type === 'float') assertFloat32Value(item.data as number, `Mock content[set][${idx}]`, 'content');
      const el = this.elements.get(item.addr);
      if (el === undefined || !el.type.isLink()) {
        throw new ScServerError('RPC_ERROR', `Mock content[set]: addr ${item.addr} is not a live link`);
      }
      el.contentType = item.type === 'binary' ? 'string' : item.type;
      el.contentValue = item.data;
      return true;
    });
  }

  async getLinkContentsSettled(addrs: readonly ScAddr[]): Promise<ScBatchItemOutcome<ScLinkContentValue>[]> {
    this.rpcCounts.getLinkContentsSettled++;
    for (let i = 0; i < addrs.length; i++) {
      assertScAddr(addrs[i]!, `Mock content[get][${i}].addr`, 'content', false);
    }
    return addrs.map((addr) => {
      if (this.unreadableLinkAddrs.has(addr)) {
        return { ok: false, error: `Simulated unreadable link ${addr}` };
      }
      const el = this.elements.get(addr);
      if (el === undefined || !el.type.isLink()) {
        return { ok: false, error: `Addr ${addr} is not a live link` };
      }
      return {
        ok: true,
        value: {
          type: el.contentType ?? 'string',
          value: el.contentValue ?? '',
        },
      };
    });
  }

  async searchLinksByContents(contents: readonly (string | number)[]): Promise<ScAddr[][]> {
    this.rpcCounts.searchLinksByContents++;
    return contents.map((query, idx) => {
      if (typeof query === 'number') assertSearchNumericValue(query, `Mock content[find][${idx}]`);
      const hits: ScAddr[] = [];
      for (const el of this.elements.values()) {
        if (el.type.isLink() && el.contentValue === query) hits.push(el.addr);
      }
      return hits;
    });
  }

  async searchLinksByContentSubstrings(substrings: readonly string[]): Promise<ScAddr[][]> {
    this.rpcCounts.searchLinksByContentSubstrings++;
    for (let i = 0; i < substrings.length; i++) {
      if (substrings[i]!.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', `Mock content[find_links_by_substr][${i}] must be non-empty`, {
          action: 'content',
        });
      }
    }
    if (this.disableSubstringSearch) {
      throw new ScServerError('RPC_ERROR', 'search_by_substring is disabled', { action: 'content' });
    }
    // Live `sc-server@0.10.2` `find_links_by_substr` is case-sensitive!
    return substrings.map((sub) => {
      const hits: ScAddr[] = [];
      for (const el of this.elements.values()) {
        if (el.type.isLink() && typeof el.contentValue === 'string' && el.contentValue.includes(sub)) {
          hits.push(el.addr);
        }
      }
      return hits;
    });
  }

  async queryKeynodes(requests: readonly ScKeynodeRequest[]): Promise<ScAddr[]> {
    this.rpcCounts.queryKeynodes++;
    for (let i = 0; i < requests.length; i++) {
      const req = requests[i]!;
      if (!isValidWireSystemIdtf(req.idtf)) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `Mock keynodes[${i}].idtf must be a valid non-empty ASCII system identifier, got ${JSON.stringify(req.idtf)}`,
          { action: 'keynodes' },
        );
      }
    }
    return requests.map((req) => {
      const found = this.findBySystemIdtfSync(req.idtf);
      if (found > 0) return found;
      if (req.command === 'find') return 0;
      const scType = new ScType(unwrapScTypeBits(req.elType));
      return this.seedKeynode(req.idtf, scType);
    });
  }

  async searchByTemplate(template: ScTemplateInput): Promise<ScTemplateMatch[]> {
    this.rpcCounts.searchByTemplate++;
    let triples: readonly ScTemplateTriple[];
    if (template.kind === 'triples') {
      triples = template.triples;
    } else if (template.kind === 'scs') {
      triples = this.compileSimpleScsTemplate(template.scs);
    } else {
      return [];
    }
    // Enforce live `sc-machine` `sc_template.cpp:358`: constant `ScType` slots are forbidden in `search_template`!
    for (const triple of triples) {
      for (const item of triple) {
        if (item.type === 'type') {
          const bits = unwrapScTypeBits(item.value);
          if ((bits & SC_TYPE_CONST) !== 0) {
            throw new ScServerError(
              'RPC_ERROR',
              `InvalidParams: Specified sc-type 0x${bits.toString(16)} for sc-template item is constant sc-type`,
              { action: 'search_template' },
            );
          }
        }
      }
    }
    const aliases: Record<string, number> = {};
    for (let t = 0; t < triples.length; t++) {
      const triple = triples[t]!;
      for (let slot = 0; slot < 3; slot++) {
        const item = triple[slot]!;
        const col = t * 3 + slot;
        if (item.alias !== undefined && item.alias.length > 0 && aliases[item.alias] === undefined) {
          aliases[item.alias] = col;
        }
      }
    }

    const results: ScTemplateMatch[] = [];
    const backtrack = (tripleIdx: number, row: ScAddr[], boundAliases: Map<string, ScAddr>): void => {
      if (tripleIdx === triples.length) {
        results.push({ aliases, addrs: [...row] });
        return;
      }

      const [srcSpec, connSpec, trgSpec] = triples[tripleIdx]!;
      const candidates = this.candidateConnectors(connSpec, boundAliases);

      for (const conn of candidates) {
        if (conn.src === undefined || conn.trg === undefined) continue;
        // Support undirected CommonEdge matching in both directions just like `sc-machine`.
        const orientations: Array<readonly [ScAddr, ScAddr]> = conn.type.isCommonEdge()
          ? conn.src === conn.trg
            ? [[conn.src, conn.trg]]
            : [
                [conn.src, conn.trg],
                [conn.trg, conn.src],
              ]
          : [[conn.src, conn.trg]];

        for (const [candSrc, candTrg] of orientations) {
          const nextBound = new Map(boundAliases);
          if (!this.matchSlot(srcSpec, candSrc, nextBound)) continue;
          if (!this.matchSlot(connSpec, conn.addr, nextBound)) continue;
          if (!this.matchSlot(trgSpec, candTrg, nextBound)) continue;

          row.push(candSrc, conn.addr, candTrg);
          backtrack(tripleIdx + 1, row, nextBound);
          row.length -= 3;
        }
      }
    };

    backtrack(0, [], new Map());
    return results;
  }

  /** Compiles simple SCs template statements (`a _-> _b;;`, `a _=> rel:: _b;;`) with live `0.10.2` parity. */
  private compileSimpleScsTemplate(scs: string): ScTemplateTriple[] {
    const trimmed = scs.trim();
    if (trimmed.length === 0 || !trimmed.endsWith(';;')) {
      throw new ScServerError('RPC_ERROR', `ParseError: SCs template must end with ";;" (got ${JSON.stringify(scs)})`, {
        action: 'search_template',
      });
    }
    const rawStatements = trimmed.slice(0, -2).split(';;');
    const statements: string[] = [];
    for (const raw of rawStatements) {
      const stmt = raw.trim();
      if (stmt.length === 0) {
        throw new ScServerError('RPC_ERROR', `ParseError: empty statement in SCs template ${JSON.stringify(scs)}`, {
          action: 'search_template',
        });
      }
      statements.push(stmt);
    }
    const seenAliases = new Set<string>();
    const toItem = (token: string): ScTemplateTripleItem => {
      if (token.startsWith('_')) {
        if (seenAliases.has(token)) return { type: 'alias', value: token };
        seenAliases.add(token);
        // Live `sc-machine@0.10.2` parity: untyped `_el` compiles to `ScType.VarNode` (matches only
        // constant nodes/classes/structures/links via UpConstType; rejects Var* and connectors).
        return { type: 'type', value: ScType.VarNode, alias: token };
      }
      const addr = this.findBySystemIdtfSync(token);
      if (addr <= 0) {
        throw new ScServerError('RPC_ERROR', `InvalidState: unknown constant system_idtf "${token}" in SCs template`, {
          action: 'search_template',
        });
      }
      return { type: 'addr', value: addr };
    };
    const triples: ScTemplateTriple[] = [];
    for (let i = 0; i < statements.length; i++) {
      const m = /^(\S+)\s+(_->|_=>)\s+(?:(\S+?)(::|:)\s+)?(\S+)$/.exec(statements[i]!);
      if (m === null) {
        throw new ScServerError('RPC_ERROR', `ParseError: Mock SCs template parse error: "${statements[i]}"`, {
          action: 'search_template',
        });
      }
      if (m[4] === ':') {
        throw new ScServerError(
          'RPC_ERROR',
          `InvalidState: SCs template requires "::" attribute separator, got ":" in "${statements[i]}"`,
          { action: 'search_template' },
        );
      }
      const src = toItem(m[1]!);
      const trg = toItem(m[5]!);
      const connType = m[2] === '_=>' ? ScType.VarCommonArc : ScType.VarPermPosArc;
      if (m[3] !== undefined) {
        const attr = toItem(m[3]);
        const arcAlias = `__scs_arc_${i}`;
        triples.push([src, { type: 'type', value: connType, alias: arcAlias }, trg]);
        triples.push([attr, { type: 'type', value: ScType.VarPermPosArc }, { type: 'alias', value: arcAlias }]);
      } else {
        triples.push([src, { type: 'type', value: connType }, trg]);
      }
    }
    return triples;
  }

  /* ----------------------------------------------------- Internal Helpers */

  private allocElement(type: ScType, src?: ScAddr, trg?: ScAddr): ScAddr {
    const addr = this.freeAddrs.pop() ?? this.nextAddr++;
    this.elements.set(addr, { addr, type, src, trg });
    return addr;
  }

  private attachSystemIdtfInternal(targetAddr: ScAddr, idtf: string, nrelSysAddr: ScAddr): void {
    const linkAddr = this.seedLink(ScType.ConstNodeLink, idtf, 'string');
    const commonArc = this.allocElement(ScType.ConstCommonArc, targetAddr, linkAddr);
    this.allocElement(ScType.ConstPermPosArc, nrelSysAddr, commonArc);
  }

  private findBySystemIdtfSync(idtf: string): ScAddr {
    // Fast lookup over live `nrel_system_identifier` triples.
    let nrelSysAddr = 0;
    for (const el of this.elements.values()) {
      if (el.type.isLink() && el.contentValue === 'nrel_system_identifier') {
        for (const arc of this.elements.values()) {
          if (arc.type.isCommonArc() && arc.trg === el.addr && arc.src !== undefined) {
            nrelSysAddr = arc.src;
            break;
          }
        }
        if (nrelSysAddr > 0) break;
      }
    }
    if (nrelSysAddr === 0) return 0;

    const matchingLinkAddrs = new Set<ScAddr>();
    for (const el of this.elements.values()) {
      if (el.type.isLink() && el.contentValue === idtf) matchingLinkAddrs.add(el.addr);
    }
    if (matchingLinkAddrs.size === 0) return 0;

    for (const commonArc of this.elements.values()) {
      if (!commonArc.type.isCommonArc() || commonArc.src === undefined || commonArc.trg === undefined) continue;
      if (!matchingLinkAddrs.has(commonArc.trg)) continue;
      for (const nrelArc of this.elements.values()) {
        if (
          nrelArc.type.isMembershipArc() &&
          nrelArc.type.isPos() &&
          nrelArc.src === nrelSysAddr &&
          nrelArc.trg === commonArc.addr
        ) {
          return commonArc.src;
        }
      }
    }
    return 0;
  }

  private candidateConnectors(spec: ScTemplateTripleItem, boundAliases: ReadonlyMap<string, ScAddr>): StoredElement[] {
    if (spec.type === 'addr') {
      const el = this.elements.get(spec.value);
      return el !== undefined && el.type.isConnector() ? [el] : [];
    }
    if (spec.type === 'alias') {
      const bound = boundAliases.get(spec.value);
      const el = bound !== undefined ? this.elements.get(bound) : undefined;
      return el !== undefined && el.type.isConnector() ? [el] : [];
    }
    const required = unwrapScTypeBits(spec.value);
    const out: StoredElement[] = [];
    for (const el of this.elements.values()) {
      if (el.type.isConnector() && matchesTemplateType(el.type.value, required)) {
        out.push(el);
      }
    }
    return out;
  }

  private matchSlot(spec: ScTemplateTripleItem, addr: ScAddr, boundAliases: Map<string, ScAddr>): boolean {
    const el = this.elements.get(addr);
    if (el === undefined) return false;

    if (spec.type === 'addr') {
      if (addr !== spec.value) return false;
    } else if (spec.type === 'alias') {
      const expected = boundAliases.get(spec.value);
      if (expected !== addr) return false;
    } else {
      const required = unwrapScTypeBits(spec.value);
      if (!matchesTemplateType(el.type.value, required)) return false;
    }

    if (spec.alias !== undefined && spec.alias.length > 0) {
      const existing = boundAliases.get(spec.alias);
      if (existing !== undefined && existing !== addr) return false;
      boundAliases.set(spec.alias, addr);
    }
    return true;
  }

  private dispatchEventFrames(
    frames: readonly { readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }[],
  ): void {
    if (this.eventDeliveryMode === 'manual') {
      this.queuedServerEventFrames.push(...frames);
      return;
    }
    for (const item of frames) {
      if (item.socket.readyState === WS_READY_STATE.OPEN) {
        item.socket.simulateJsonMessage(item.frame);
      }
    }
  }

  private collectSingleAddrEventFrames(
    eventType: string,
    addr: ScAddr,
  ): Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> {
    const out: Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> = [];
    for (const [eventId, sub] of this.activeEvents) {
      if (sub.socket !== undefined && sub.type === eventType && sub.addr === addr) {
        out.push({
          socket: sub.socket,
          frame: { id: eventId, status: 1, event: 1, payload: [addr, 0, 0], errors: [] },
        });
      }
    }
    return out;
  }

  private collectAfterGenerateFrames(
    connectorAddr: ScAddr,
    scType: ScType,
    src: ScAddr,
    trg: ScAddr,
  ): Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> {
    const out: Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> = [];
    const isUndirected = scType.isCommonEdge();
    for (const [eventId, sub] of this.activeEvents) {
      if (sub.socket === undefined) continue;
      if (sub.addr === src) {
        if (
          sub.type === SC_EVENT_TYPE.AfterGenerateConnector ||
          (isUndirected && sub.type === SC_EVENT_TYPE.AfterGenerateEdge) ||
          (!isUndirected && sub.type === SC_EVENT_TYPE.AfterGenerateOutgoingArc)
        ) {
          out.push({
            socket: sub.socket,
            frame: { id: eventId, status: 1, event: 1, payload: [src, connectorAddr, trg], errors: [] },
          });
        }
      }
      if (sub.addr === trg && (src !== trg || !isUndirected)) {
        if (
          (sub.type === SC_EVENT_TYPE.AfterGenerateConnector && src !== trg) ||
          (isUndirected && sub.type === SC_EVENT_TYPE.AfterGenerateEdge && src !== trg) ||
          (!isUndirected && sub.type === SC_EVENT_TYPE.AfterGenerateIncomingArc)
        ) {
          out.push({
            socket: sub.socket,
            frame: { id: eventId, status: 1, event: 1, payload: [trg, connectorAddr, src], errors: [] },
          });
        }
      }
    }
    return out;
  }

  private deleteElementsSyncWithEvents(
    addrs: readonly ScAddr[],
  ): Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> {
    const out: Array<{ readonly socket: MockWebSocket; readonly frame: Record<string, unknown> }> = [];
    const queue = [...addrs];
    while (queue.length > 0) {
      const target = queue.shift()!;
      const el = this.elements.get(target);
      if (el === undefined) continue;
      if (el.type.isConnector() && el.src !== undefined && el.trg !== undefined) {
        const isUndirected = el.type.isCommonEdge();
        for (const [eventId, sub] of this.activeEvents) {
          if (sub.socket === undefined) continue;
          if (sub.addr === el.src) {
            if (
              sub.type === SC_EVENT_TYPE.BeforeEraseConnector ||
              (isUndirected && sub.type === SC_EVENT_TYPE.BeforeEraseEdge) ||
              (!isUndirected && sub.type === SC_EVENT_TYPE.BeforeEraseOutgoingArc)
            ) {
              out.push({
                socket: sub.socket,
                frame: { id: eventId, status: 1, event: 1, payload: [el.src, el.addr, el.trg], errors: [] },
              });
            }
          }
          if (sub.addr === el.trg && (el.src !== el.trg || !isUndirected)) {
            if (
              (sub.type === SC_EVENT_TYPE.BeforeEraseConnector && el.src !== el.trg) ||
              (isUndirected && sub.type === SC_EVENT_TYPE.BeforeEraseEdge && el.src !== el.trg) ||
              (!isUndirected && sub.type === SC_EVENT_TYPE.BeforeEraseIncomingArc)
            ) {
              out.push({
                socket: sub.socket,
                frame: { id: eventId, status: 1, event: 1, payload: [el.trg, el.addr, el.src], errors: [] },
              });
            }
          }
        }
      }
      out.push(...this.collectSingleAddrEventFrames(SC_EVENT_TYPE.BeforeEraseElement, target));
      this.elements.delete(target);
      for (const [eventId, sub] of [...this.activeEvents]) {
        if (sub.addr === target) this.activeEvents.delete(eventId);
      }
      this.freeAddrs.push(target);
      for (const other of this.elements.values()) {
        if (other.src === target || other.trg === target) {
          queue.push(other.addr);
        }
      }
    }
    return out;
  }
}
