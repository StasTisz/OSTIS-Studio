/*
 * Typed JSON-RPC protocol client covering all 9 working `sc-server@0.10.2+` commands.
 * Enforces empty-batch short-circuiting, strict error normalization, `content` index-shift
 * realignment, `5.0` float serialization, `events` mutex serialization, and `eventId >= 0`.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import {
  isValidScEventId,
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
  type ScWireEventListener,
} from './types.ts';
import {
  assertRpcSuccess,
  encodeTemplatePayload,
  parseAddrRow,
  parseLinkContentResult,
  realignShiftedBatchPayload,
  serializeCreateElementsPayload,
  serializeSetLinkContentsPayload,
} from './wireCodec.ts';
import {
  assertScAddr,
  assertSearchNumericValue,
  isInvalidScAddrCheckError,
  isUnattributedBatchFailure,
  parseGenerateTemplatePayload,
  parseSearchTemplatePayload,
  parseStringMatrixPayload,
  validateEventCreateSpecs,
  validateKeynodeRequests,
} from './wireValidation.ts';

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

  /** Queries canonical 16-bit `ScType` values for `addrs` (bisects on `InvalidParams` for deleted addrs). */
  async checkElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]> {
    if (addrs.length === 0) return [];
    for (let i = 0; i < addrs.length; i++) {
      assertScAddr(addrs[i]!, `check_elements[${i}]`, 'check_elements', true);
    }
    return this.checkElementsRange(addrs, options);
  }

  private async checkElementsRange(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]> {
    const response = await this.transport.sendRequest<unknown>('check_elements', [...addrs], options);
    if (isInvalidScAddrCheckError(response.errors)) {
      if (addrs.length === 1) return [ScType.Unknown];
      const mid = addrs.length >> 1;
      const left = await this.checkElementsRange(addrs.slice(0, mid), options);
      const right = await this.checkElementsRange(addrs.slice(mid), options);
      return [...left, ...right];
    }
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
      assertScAddr(outputStructure, `create_elements_by_scs[${i}].outputStructure`, 'create_elements_by_scs', true);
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
      assertScAddr(addrs[i]!, `delete_elements[${i}]`, 'delete_elements', true);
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
    if (isUnattributedBatchFailure(items.length, response)) {
      const mid = items.length >> 1;
      const left = await this.setLinkContentsSettled(items.slice(0, mid), options);
      const right = await this.setLinkContentsSettled(items.slice(mid), options);
      return [...left, ...right];
    }
    const compact = Array.isArray(response.payload) ? response.payload : [];
    return realignShiftedBatchPayload(items.length, compact, response.errors, response.status, (v) => Boolean(v));
  }

  /** Reads link contents in a batch (throws on any batch error to prevent shifted alignment). */
  async getLinkContents(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScLinkContentValue[]> {
    if (addrs.length === 0) return [];
    const payload = addrs.map((addr, i) => {
      assertScAddr(addr, `content[get][${i}].addr`, 'content', false);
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
   * from `responsePayload` and bisecting unattributed non-link/deleted failures.
   */
  async getLinkContentsSettled(
    addrs: readonly ScAddr[],
    options?: ScRpcCallOptions,
  ): Promise<ScBatchItemOutcome<ScLinkContentValue>[]> {
    if (addrs.length === 0) return [];
    const payload = addrs.map((addr, i) => {
      assertScAddr(addr, `content[get][${i}].addr`, 'content', false);
      return { command: 'get' as const, addr };
    });
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    if (isUnattributedBatchFailure(addrs.length, response)) {
      const mid = addrs.length >> 1;
      const left = await this.getLinkContentsSettled(addrs.slice(0, mid), options);
      const right = await this.getLinkContentsSettled(addrs.slice(mid), options);
      return [...left, ...right];
    }
    const compact = Array.isArray(response.payload) ? response.payload : [];
    return realignShiftedBatchPayload(addrs.length, compact, response.errors, response.status, parseLinkContentResult);
  }

  /** Finds link `ScAddr` lists whose content exactly matches each query. */
  async searchLinksByContents(contents: readonly (string | number)[], options?: ScRpcCallOptions): Promise<ScAddr[][]> {
    if (contents.length === 0) return [];
    const payload = contents.map((data, i) => {
      if (typeof data === 'number') {
        assertSearchNumericValue(data, `content[find][${i}]`);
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

  /** Finds link `ScAddr` lists matching each non-empty substring (requires `search_by_substring = true`). */
  async searchLinksByContentSubstrings(substrings: readonly string[], options?: ScRpcCallOptions): Promise<ScAddr[][]> {
    if (substrings.length === 0) return [];
    const payload = substrings.map((data, i) => {
      if (data.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', `content[find_links_by_substr][${i}] substring must be non-empty`, {
          action: 'content',
        });
      }
      return { command: 'find_links_by_substr' as const, data };
    });
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    assertRpcSuccess('content', response);
    if (!Array.isArray(response.payload) || response.payload.length !== substrings.length) {
      throw new ScServerError('PROTOCOL_ERROR', 'content[find_links_by_substr] returned unexpected payload length', {
        action: 'content',
      });
    }
    return response.payload.map((row) => parseAddrRow(row, 'content'));
  }

  /** Finds matching link string contents by non-empty substring (requires `search_by_substring = true`). */
  async searchLinkContentsByContentSubstrings(
    substrings: readonly string[],
    options?: ScRpcCallOptions,
  ): Promise<string[][]> {
    if (substrings.length === 0) return [];
    const payload = substrings.map((data, i) => {
      if (data.length === 0) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `content[find_strings_by_substr][${i}] substring must be non-empty`,
          { action: 'content' },
        );
      }
      return { command: 'find_strings_by_substr' as const, data };
    });
    const response = await this.transport.sendRequest<unknown>('content', payload, options);
    assertRpcSuccess('content', response);
    return parseStringMatrixPayload(response.payload, substrings.length, 'content[find_strings_by_substr]');
  }

  /* ----------------------------------------------------- 6. keynodes */

  /** Executes a batch of explicit `find` (read-only) and/or `resolve` (create-if-missing) keynode requests. */
  async queryKeynodes(requests: readonly ScKeynodeRequest[], options?: ScRpcCallOptions): Promise<ScAddr[]> {
    if (requests.length === 0) return [];
    const payload = validateKeynodeRequests(requests);

    const response = await this.transport.sendRequest<unknown>('keynodes', payload, options);
    assertRpcSuccess('keynodes', response);
    const addrs = parseAddrRow(response.payload, 'keynodes');
    if (addrs.length !== requests.length) {
      throw new ScServerError(
        'PROTOCOL_ERROR',
        `keynodes returned ${addrs.length} addrs for ${requests.length} items`,
        { action: 'keynodes' },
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
    const payload = encodeTemplatePayload(template, params, 'search');
    const response = await this.transport.sendRequest<unknown>('search_template', payload, options);
    if (response.errors.length > 0) {
      assertRpcSuccess('search_template', response);
    }
    if (!response.status) {
      return [];
    }
    return parseSearchTemplatePayload(response.payload);
  }

  /* ----------------------------------------------------- 8. generate_template */

  /** Generates a template instantiation in `sc-memory` (returns `null` when `status` is `false`). */
  async generateByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: ScRpcCallOptions,
  ): Promise<ScTemplateMatch | null> {
    if (template.kind === 'triples' && template.triples.length === 0) return null;
    const payload = encodeTemplatePayload(template, params, 'generate');
    const response = await this.transport.sendRequest<unknown>('generate_template', payload, options);
    if (response.errors.length > 0) {
      assertRpcSuccess('generate_template', response);
    }
    if (!response.status) {
      return null;
    }
    return parseGenerateTemplatePayload(response.payload);
  }

  /* ----------------------------------------------------- 9. events (serialized!) */

  /**
   * Creates elementary `ScEvent` subscriptions sequentially one-by-one inside the events mutex
   * (preventing `sc-server`'s non-atomic batch leak by rolling back created IDs on any failure).
   */
  async createEvents(specs: readonly ScEventCreateSpec[], options?: ScRpcCallOptions): Promise<number[]> {
    if (specs.length === 0) return [];
    const wireCreate = validateEventCreateSpecs(specs);

    return this.enqueueEventOp(async () => {
      const createdIds: number[] = [];
      try {
        for (const wireSpec of wireCreate) {
          createdIds.push(await this.createSingleEvent(wireSpec, options));
        }
        return createdIds;
      } catch (err) {
        if (createdIds.length > 0) {
          try {
            await this.transport.sendRequest<unknown>('events', { delete: createdIds }, options);
          } catch (rollbackErr) {
            void rollbackErr;
          }
        }
        throw err;
      }
    });
  }

  /**
   * Optimistically creates a batch of elementary `ScEvent` subscriptions in ONE WebSocket RTT
   * inside the events mutex. Callers MUST pre-verify target `ScAddr` liveness (e.g. via `checkElements`)
   * because `sc-server@0.10.2` aborts mid-batch without returning created IDs on invalid addresses.
   */
  async createEventsBatch(specs: readonly ScEventCreateSpec[], options?: ScRpcCallOptions): Promise<number[]> {
    if (specs.length === 0) return [];
    const wireCreate = validateEventCreateSpecs(specs);
    return this.enqueueEventOp(() => this.sendCreateEventsWire(wireCreate, options));
  }

  /**
   * Creates elementary `ScEvent` subscriptions one-by-one without rolling back valid entries on
   * per-item failures, preventing server subscription leaks when a target element was deleted.
   */
  async createEventsSettled(
    specs: readonly ScEventCreateSpec[],
    options?: ScRpcCallOptions,
  ): Promise<ScBatchItemOutcome<number>[]> {
    if (specs.length === 0) return [];
    const wireCreate = validateEventCreateSpecs(specs);

    return this.enqueueEventOp(async () => {
      const outcomes: ScBatchItemOutcome<number>[] = [];
      for (let i = 0; i < wireCreate.length; i++) {
        try {
          const [id] = await this.sendCreateEventsWire([wireCreate[i]!], options);
          outcomes.push({ ok: true, value: id! });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          outcomes.push({ ok: false, error: message });
          if (err instanceof ScServerError && err.code === 'TRANSPORT_CLOSED') {
            for (let j = i + 1; j < wireCreate.length; j++) outcomes.push({ ok: false, error: message });
            break;
          }
        }
      }
      return outcomes;
    });
  }

  private async createSingleEvent(
    wireSpec: { readonly type: string; readonly addr: ScAddr },
    options?: ScRpcCallOptions,
  ): Promise<number> {
    const [id] = await this.sendCreateEventsWire([wireSpec], options);
    return id!;
  }

  private async sendCreateEventsWire(
    wireCreate: ReadonlyArray<{ readonly type: string; readonly addr: ScAddr }>,
    options?: ScRpcCallOptions,
  ): Promise<number[]> {
    const response = await this.transport.sendRequest<unknown>('events', { create: wireCreate }, options);
    assertRpcSuccess('events', response);
    if (!Array.isArray(response.payload) || response.payload.length !== wireCreate.length) {
      throw new ScServerError('PROTOCOL_ERROR', 'events.create returned unexpected payload length', {
        action: 'events',
      });
    }
    const ids: number[] = [];
    for (const id of response.payload) {
      if (typeof id !== 'number' || !isValidScEventId(id)) {
        throw new ScServerError('PROTOCOL_ERROR', `events.create returned invalid event id ${String(id)}`, {
          action: 'events',
        });
      }
      ids.push(id);
    }
    return ids;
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
