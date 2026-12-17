/*
 * Typed JSON-RPC protocol client covering all 9 working `sc-server@0.10.2+` commands.
 * Enforces empty-batch short-circuiting, strict error normalization, `content` index-shift
 * realignment, `5.0` float serialization, `events` mutex serialization, and `eventId >= 0`.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { isValidScTypeBits, ScType } from '../core/scType.ts';
import {
  isValidScEventId,
  SC_EVENT_TYPE,
  ScServerError,
  type ScBatchItemOutcome,
  type ScConstructionItem,
  type ScCreateByScsItem,
  type ScEventCreateSpec,
  type ScKeynodeRequest,
  type ScLinkContentValue,
  type ScRpcCallOptions,
  type ScRpcTransport,
  type ScSetLinkContentItem,
  type ScTemplateInput,
  type ScTemplateMatch,
  type ScTemplateParams,
  type ScWireAction,
  type ScWireEventListener,
} from './types.ts';
import {
  assertRpcSuccess,
  encodeTemplatePayload,
  parseAddrRow,
  parseAliasesMap,
  parseLinkContentResult,
  realignShiftedBatchPayload,
  serializeCreateElementsPayload,
  serializeSetLinkContentsPayload,
  unwrapScTypeBits,
} from './wireCodec.ts';

const VALID_EVENT_TYPES = new Set<string>(Object.values(SC_EVENT_TYPE));

function assertNonNegativeAddr(addr: number, context: string, action: ScWireAction): void {
  if (!Number.isInteger(addr) || addr < 0) {
    throw new ScServerError('VALIDATION_ERROR', `${context} must be a non-negative integer, got ${String(addr)}`, {
      action,
    });
  }
}

function assertPositiveAddr(addr: number, context: string, action: ScWireAction): void {
  if (!Number.isInteger(addr) || addr <= 0) {
    throw new ScServerError('VALIDATION_ERROR', `${context} must be a positive integer, got ${String(addr)}`, {
      action,
    });
  }
}

/**
 * Pure ES2023 JSON-RPC client implementing the 9 working `sc-server@0.10.2+` commands
 * over an injected `ScRpcTransport`.
 */
export class ScProtocolClient {
  private readonly transport: ScRpcTransport;
  /** Serializes `events` create/delete calls because `ScMemoryJsonEventsManager` has no server mutex. */
  private eventQueue: Promise<void> = Promise.resolve();

  constructor(transport: ScRpcTransport) {
    this.transport = transport;
  }

  /** Forwards server-pushed `ScEvent` frames from the underlying transport. */
  subscribeEvent(listener: ScWireEventListener): () => void {
    return this.transport.subscribeEvent(listener);
  }

  /* ----------------------------------------------------- 1. check_elements */

  /** Queries canonical 16-bit `ScType` values for `addrs` (short-circuits empty arrays). */
  async checkElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]> {
    if (addrs.length === 0) return [];
    for (let i = 0; i < addrs.length; i++) {
      assertNonNegativeAddr(addrs[i]!, `check_elements[${i}]`, 'check_elements');
    }
    const response = await this.transport.sendRequest<unknown>('check_elements', [...addrs], options);
    assertRpcSuccess('check_elements', response);
    const bitsList = parseAddrRow(response.payload, 'check_elements');
    if (bitsList.length !== addrs.length) {
      throw new ScServerError(
        'PROTOCOL_ERROR',
        `check_elements returned ${bitsList.length} types for ${addrs.length} addrs`,
        { action: 'check_elements' },
      );
    }
    return bitsList.map((bits) => new ScType(bits));
  }

  /* ----------------------------------------------------- 2. create_elements */

  /** Creates nodes, links, and connectors in topological order (`ref < index`). */
  async createElements(items: readonly ScConstructionItem[], options?: ScRpcCallOptions): Promise<ScAddr[]> {
    if (items.length === 0) return [];
    const rawPayloadJson = serializeCreateElementsPayload(items);
    const response = await this.transport.sendRequest<unknown>('create_elements', undefined, {
      ...options,
      rawPayloadJson,
    });
    assertRpcSuccess('create_elements', response);
    const addrs = parseAddrRow(response.payload, 'create_elements');
    if (addrs.length !== items.length) {
      throw new ScServerError(
        'PROTOCOL_ERROR',
        `create_elements returned ${addrs.length} addrs for ${items.length} items`,
        { action: 'create_elements' },
      );
    }
    return addrs;
  }

  /* ----------------------------------------------------- 3. create_elements_by_scs */

  /** Executes SCs statements on `sc-server` (returns per-statement success flags; no `ScAddr`s). */
  async createElementsByScs(items: readonly ScCreateByScsItem[], options?: ScRpcCallOptions): Promise<boolean[]> {
    if (items.length === 0) return [];
    const payload = items.map((item, i) => {
      if (typeof item === 'string') {
        return { scs: item, output_structure: 0 };
      }
      const outputStructure = item.outputStructure ?? 0;
      assertNonNegativeAddr(outputStructure, `create_elements_by_scs[${i}].outputStructure`, 'create_elements_by_scs');
      return { scs: item.scs, output_structure: outputStructure };
    });
    const response = await this.transport.sendRequest<unknown>('create_elements_by_scs', payload, options);
    assertRpcSuccess('create_elements_by_scs', response);
    if (!Array.isArray(response.payload) || response.payload.length !== items.length) {
      throw new ScServerError(
        'PROTOCOL_ERROR',
        `create_elements_by_scs returned unexpected payload length for ${items.length} items`,
        { action: 'create_elements_by_scs' },
      );
    }
    return response.payload.map((flag) => Boolean(flag));
  }

  /* ----------------------------------------------------- 4. delete_elements */

  /** Erases elements by `ScAddr` (short-circuits empty arrays to avoid server `[true]` quirk). */
  async deleteElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<boolean> {
    if (addrs.length === 0) return true;
    for (let i = 0; i < addrs.length; i++) {
      assertNonNegativeAddr(addrs[i]!, `delete_elements[${i}]`, 'delete_elements');
    }
    const response = await this.transport.sendRequest<unknown>('delete_elements', [...addrs], options);
    assertRpcSuccess('delete_elements', response);
    return response.status;
  }

  /* ----------------------------------------------------- 5. content */

  /** Sets link contents in a batch (`5.0` float serialization; throws on any batch error). */
  async setLinkContents(items: readonly ScSetLinkContentItem[], options?: ScRpcCallOptions): Promise<boolean[]> {
    if (items.length === 0) return [];
    const rawPayloadJson = serializeSetLinkContentsPayload(items);
    const response = await this.transport.sendRequest<unknown>('content', undefined, {
      ...options,
      rawPayloadJson,
    });
    assertRpcSuccess('content', response);
    if (!Array.isArray(response.payload) || response.payload.length !== items.length) {
      throw new ScServerError('PROTOCOL_ERROR', `content[set] returned unexpected payload length`, {
        action: 'content',
      });
    }
    return response.payload.map((flag) => Boolean(flag));
  }

  /**
   * Sets link contents in a batch while compensating for `sc-server` omitting failed items
   * from `responsePayload` (realigning outcomes to the original request indices via `errors[].ref`).
   */
  async setLinkContentsSettled(
    items: readonly ScSetLinkContentItem[],
    options?: ScRpcCallOptions,
  ): Promise<ScBatchItemOutcome<boolean>[]> {
    if (items.length === 0) return [];
    const rawPayloadJson = serializeSetLinkContentsPayload(items);
    const response = await this.transport.sendRequest<unknown>('content', undefined, {
      ...options,
      rawPayloadJson,
    });
    const compact = Array.isArray(response.payload) ? response.payload : [];
    return realignShiftedBatchPayload(items.length, compact, response.errors, response.status, (v) => Boolean(v));
  }

  /** Reads link contents in a batch (throws on any batch error to prevent shifted alignment). */
  async getLinkContents(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScLinkContentValue[]> {
    if (addrs.length === 0) return [];
    const payload = addrs.map((addr, i) => {
      assertPositiveAddr(addr, `content[get][${i}].addr`, 'content');
      return { command: 'get' as const, addr };
    });
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    assertRpcSuccess('content', response);
    if (!Array.isArray(response.payload) || response.payload.length !== addrs.length) {
      throw new ScServerError('PROTOCOL_ERROR', `content[get] returned unexpected payload length`, {
        action: 'content',
      });
    }
    return response.payload.map((entry, idx) => parseLinkContentResult(entry, idx));
  }

  /**
   * Reads link contents in a batch while compensating for `sc-server` omitting failed items
   * from `responsePayload` (realigning outcomes to the original request indices via `errors[].ref`).
   */
  async getLinkContentsSettled(
    addrs: readonly ScAddr[],
    options?: ScRpcCallOptions,
  ): Promise<ScBatchItemOutcome<ScLinkContentValue>[]> {
    if (addrs.length === 0) return [];
    const payload = addrs.map((addr, i) => {
      assertPositiveAddr(addr, `content[get][${i}].addr`, 'content');
      return { command: 'get' as const, addr };
    });
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    const compact = Array.isArray(response.payload) ? response.payload : [];
    return realignShiftedBatchPayload(addrs.length, compact, response.errors, response.status, parseLinkContentResult);
  }

  /** Finds link `ScAddr` lists whose content exactly matches each query. */
  async searchLinksByContents(contents: readonly (string | number)[], options?: ScRpcCallOptions): Promise<ScAddr[][]> {
    if (contents.length === 0) return [];
    const payload = contents.map((data, i) => {
      if (typeof data === 'number' && !Number.isFinite(data)) {
        throw new ScServerError('VALIDATION_ERROR', `content[find][${i}] numeric query must be finite`, {
          action: 'content',
        });
      }
      return { command: 'find' as const, data };
    });
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    assertRpcSuccess('content', response);
    if (!Array.isArray(response.payload) || response.payload.length !== contents.length) {
      throw new ScServerError('PROTOCOL_ERROR', 'content[find] returned unexpected payload length', {
        action: 'content',
      });
    }
    return response.payload.map((row) => parseAddrRow(row, 'content'));
  }

  /** Finds link `ScAddr` lists matching each substring (requires `search_by_substring = true`). */
  async searchLinksByContentSubstrings(substrings: readonly string[], options?: ScRpcCallOptions): Promise<ScAddr[][]> {
    if (substrings.length === 0) return [];
    const payload = substrings.map((data) => ({ command: 'find_links_by_substr' as const, data }));
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    assertRpcSuccess('content', response);
    if (!Array.isArray(response.payload) || response.payload.length !== substrings.length) {
      throw new ScServerError('PROTOCOL_ERROR', 'content[find_links_by_substr] returned unexpected payload length', {
        action: 'content',
      });
    }
    return response.payload.map((row) => parseAddrRow(row, 'content'));
  }

  /** Finds matching link string contents by substring (requires `search_by_substring = true`). */
  async searchLinkContentsByContentSubstrings(
    substrings: readonly string[],
    options?: ScRpcCallOptions,
  ): Promise<string[][]> {
    if (substrings.length === 0) return [];
    const payload = substrings.map((data) => ({ command: 'find_strings_by_substr' as const, data }));
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    assertRpcSuccess('content', response);
    if (!Array.isArray(response.payload) || response.payload.length !== substrings.length) {
      throw new ScServerError('PROTOCOL_ERROR', 'content[find_strings_by_substr] returned unexpected payload length', {
        action: 'content',
      });
    }
    return response.payload.map((row) => {
      if (!Array.isArray(row) || row.some((v) => typeof v !== 'string')) {
        throw new ScServerError('PROTOCOL_ERROR', 'content[find_strings_by_substr] expected string[][]', {
          action: 'content',
        });
      }
      return row as string[];
    });
  }

  /* ----------------------------------------------------- 6. keynodes */

  /** Executes a batch of explicit `find` (read-only) and/or `resolve` (create-if-missing) keynode requests. */
  async queryKeynodes(requests: readonly ScKeynodeRequest[], options?: ScRpcCallOptions): Promise<ScAddr[]> {
    if (requests.length === 0) return [];
    const payload = requests.map((req, i) => {
      if (req.idtf.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', `keynodes[${i}].idtf must be non-empty`, { action: 'keynodes' });
      }
      if (req.command === 'find') {
        return { command: 'find' as const, idtf: req.idtf };
      }
      const elType = unwrapScTypeBits(req.elType);
      if (!isValidScTypeBits(elType) || !new ScType(elType).isNode()) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `keynodes[${i}] resolve requires a valid sc-node ScType, got 0x${elType.toString(16)}`,
          { action: 'keynodes' },
        );
      }
      return { command: 'resolve' as const, idtf: req.idtf, elType };
    });

    const response = await this.transport.sendRequest<unknown>('keynodes', payload, options);
    assertRpcSuccess('keynodes', response);
    const addrs = parseAddrRow(response.payload, 'keynodes');
    if (addrs.length !== requests.length) {
      throw new ScServerError(
        'PROTOCOL_ERROR',
        `keynodes returned ${addrs.length} addrs for ${requests.length} items`,
        {
          action: 'keynodes',
        },
      );
    }
    return addrs;
  }

  /* ----------------------------------------------------- 7. search_template */

  /** Searches `sc-memory` by programmatic triples, addr, idtf, or SCs template string. */
  async searchByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: ScRpcCallOptions,
  ): Promise<ScTemplateMatch[]> {
    if (template.kind === 'triples' && template.triples.length === 0) return [];
    const payload = encodeTemplatePayload(template, params);
    const response = await this.transport.sendRequest<unknown>('search_template', payload, options);
    if (response.errors.length > 0) {
      assertRpcSuccess('search_template', response);
    }
    if (!response.status) {
      return [];
    }
    if (typeof response.payload !== 'object' || response.payload === null || Array.isArray(response.payload)) {
      throw new ScServerError('PROTOCOL_ERROR', 'search_template returned non-object payload', {
        action: 'search_template',
      });
    }
    const record = response.payload as Record<string, unknown>;
    const aliases = parseAliasesMap(record['aliases'], 'search_template');
    const rawAddrs = record['addrs'];
    if (!Array.isArray(rawAddrs)) {
      throw new ScServerError('PROTOCOL_ERROR', 'search_template payload is missing addrs matrix', {
        action: 'search_template',
      });
    }
    return rawAddrs.map((row) => ({ aliases, addrs: parseAddrRow(row, 'search_template') }));
  }

  /* ----------------------------------------------------- 8. generate_template */

  /** Generates a template instantiation in `sc-memory` (returns `null` when `status` is `false`). */
  async generateByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: ScRpcCallOptions,
  ): Promise<ScTemplateMatch | null> {
    if (template.kind === 'triples' && template.triples.length === 0) return null;
    const payload = encodeTemplatePayload(template, params);
    const response = await this.transport.sendRequest<unknown>('generate_template', payload, options);
    if (response.errors.length > 0) {
      assertRpcSuccess('generate_template', response);
    }
    if (!response.status) {
      return null;
    }
    if (typeof response.payload !== 'object' || response.payload === null || Array.isArray(response.payload)) {
      throw new ScServerError('PROTOCOL_ERROR', 'generate_template returned non-object payload', {
        action: 'generate_template',
      });
    }
    const record = response.payload as Record<string, unknown>;
    const aliases = parseAliasesMap(record['aliases'], 'generate_template');
    const addrs = parseAddrRow(record['addrs'], 'generate_template');
    if (addrs.length === 0) {
      return null;
    }
    return { aliases, addrs };
  }

  /* ----------------------------------------------------- 9. events (serialized!) */

  /** Creates elementary `ScEvent` subscriptions sequentially; accepts `eventId === 0` as valid. */
  async createEvents(specs: readonly ScEventCreateSpec[], options?: ScRpcCallOptions): Promise<number[]> {
    if (specs.length === 0) return [];
    const wireCreate = specs.map((spec, i) => {
      if (!VALID_EVENT_TYPES.has(spec.type)) {
        throw new ScServerError('VALIDATION_ERROR', `events.create[${i}] invalid event type "${spec.type}"`, {
          action: 'events',
        });
      }
      assertPositiveAddr(spec.addr, `events.create[${i}].addr`, 'events');
      return { type: spec.type, addr: spec.addr };
    });

    return this.enqueueEventOp(async () => {
      const response = await this.transport.sendRequest<unknown>('events', { create: wireCreate }, options);
      assertRpcSuccess('events', response);
      if (!Array.isArray(response.payload) || response.payload.length !== specs.length) {
        throw new ScServerError('PROTOCOL_ERROR', `events.create returned unexpected payload length`, {
          action: 'events',
        });
      }
      const eventIds: number[] = [];
      for (const id of response.payload) {
        if (typeof id !== 'number' || !isValidScEventId(id)) {
          throw new ScServerError('PROTOCOL_ERROR', `events.create returned invalid event id ${String(id)}`, {
            action: 'events',
          });
        }
        eventIds.push(id);
      }
      return eventIds;
    });
  }

  /** Destroys elementary `ScEvent` subscriptions sequentially (supports `eventId === 0`). */
  async destroyEvents(eventIds: readonly number[], options?: ScRpcCallOptions): Promise<boolean> {
    if (eventIds.length === 0) return true;
    for (let i = 0; i < eventIds.length; i++) {
      const id = eventIds[i]!;
      if (!isValidScEventId(id)) {
        throw new ScServerError('VALIDATION_ERROR', `events.delete[${i}] invalid event id ${String(id)}`, {
          action: 'events',
        });
      }
    }

    return this.enqueueEventOp(async () => {
      const response = await this.transport.sendRequest<unknown>('events', { delete: [...eventIds] }, options);
      assertRpcSuccess('events', response);
      return response.status;
    });
  }

  private enqueueEventOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.eventQueue.then(fn, fn);
    this.eventQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
