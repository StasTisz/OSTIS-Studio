/*
 * Wire JSON codec, error normalizer, `5.0` float serializer, and shifted batch realigner
 * for `sc-server@0.10.2+`. Pure ES2023 without DOM or Node dependencies.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { isValidScTypeBits, SC_TYPE_UNKNOWN, ScType } from '../core/scType.ts';
import {
  SC_LINK_CONTENT_TYPE,
  ScServerError,
  type ScBatchItemOutcome,
  type ScConnectorEndpointRef,
  type ScConstructionItem,
  type ScLinkContentKind,
  type ScLinkContentTypeCode,
  type ScLinkContentValue,
  type ScRpcResponse,
  type ScSetLinkContentItem,
  type ScTemplateInput,
  type ScTemplateParams,
  type ScTemplateTripleItem,
  type ScWireAction,
  type ScWireErrorItem,
} from './types.ts';

const VALID_CONTENT_KINDS = new Set<string>(['int', 'float', 'string', 'binary']);

/* ----------------------------------------------------- Type & Content Helpers */

/** Unwraps a raw 16-bit `ScType` number or `ScType` instance to its integer bitmask. */
export function unwrapScTypeBits(type: number | ScType): number {
  return typeof type === 'number' ? type : type.value;
}

/** Converts a `ScLinkContentKind` or numeric code to the canonical wire `ScLinkContentTypeCode`. */
export function toLinkContentTypeCode(contentType: ScLinkContentKind | ScLinkContentTypeCode): ScLinkContentTypeCode {
  if (typeof contentType === 'number') {
    if (
      contentType === SC_LINK_CONTENT_TYPE.Int ||
      contentType === SC_LINK_CONTENT_TYPE.Float ||
      contentType === SC_LINK_CONTENT_TYPE.String ||
      contentType === SC_LINK_CONTENT_TYPE.Binary
    ) {
      return contentType;
    }
    throw new ScServerError('VALIDATION_ERROR', `Invalid link content_type code: ${String(contentType)}`);
  }
  switch (contentType) {
    case 'int':
      return SC_LINK_CONTENT_TYPE.Int;
    case 'float':
      return SC_LINK_CONTENT_TYPE.Float;
    case 'string':
      return SC_LINK_CONTENT_TYPE.String;
    case 'binary':
      return SC_LINK_CONTENT_TYPE.Binary;
  }
}

/**
 * Formats a finite JS number as a JSON floating-point literal guaranteed to satisfy
 * `nlohmann::json::is_number_float()` in `sc-server@0.10.2` (e.g., `5` → `"5.0"`, `-0` → `"0.0"`).
 */
export function formatJsonFloatLiteral(value: number): string {
  if (!Number.isFinite(value)) {
    throw new ScServerError('VALIDATION_ERROR', `Float link content must be finite, got ${String(value)}`);
  }
  if (Object.is(value, -0) || value === 0) return '0.0';
  if (Number.isInteger(value)) {
    const text = String(value);
    return text.includes('e') || text.includes('E') ? text : `${text}.0`;
  }
  return JSON.stringify(value);
}

/* ----------------------------------------------------- Wire Error Normalization */

function stringifyDetail(value: unknown): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function parseErrorEntries(entry: unknown): ScWireErrorItem[] {
  if (typeof entry === 'string') return entry.length > 0 ? [{ message: entry }] : [];
  // Live sc-server@0.10.2 `content` encodes per-item errors as `[refIndex, [message, ...]]` tuples!
  if (Array.isArray(entry)) {
    if (entry.length >= 2 && typeof entry[0] === 'number' && Number.isInteger(entry[0]) && entry[0] >= 0) {
      const ref = entry[0];
      const details = entry[1];
      if (typeof details === 'string' && details.length > 0) return [{ ref, message: details }];
      if (Array.isArray(details)) {
        const items: ScWireErrorItem[] = [];
        for (const msg of details) {
          if (msg === undefined || msg === null || msg === '') continue;
          items.push({ ref, message: typeof msg === 'string' ? msg : stringifyDetail(msg) });
        }
        return items.length > 0 ? items : [{ ref, message: JSON.stringify(entry) }];
      }
      if (details !== undefined && details !== null) return [{ ref, message: stringifyDetail(details) }];
    }
    return entry.length > 0 ? [{ message: JSON.stringify(entry) }] : [];
  }
  if (typeof entry === 'object' && entry !== null) {
    const record = entry as Record<string, unknown>;
    const rawMsg = record['message'];
    const rawRef = record['ref'];
    const ref = typeof rawRef === 'number' && Number.isInteger(rawRef) && rawRef >= 0 ? rawRef : undefined;
    if (typeof rawMsg === 'string') return [ref !== undefined ? { ref, message: rawMsg } : { message: rawMsg }];
    if (Object.keys(record).length === 0) return [];
    const text = JSON.stringify(record);
    return [ref !== undefined ? { ref, message: text } : { message: text }];
  }
  return entry === undefined || entry === null ? [] : [{ message: String(entry) }];
}

/**
 * Normalizes all `sc-server@0.10.2` wire `errors` variants (`[]`, `""`, `string`,
 * `Array<{ ref?, message }>`, `Array<[ref, string[]]>`, `{}` empty object, or structured object).
 */
export function normalizeWireErrors(raw: unknown): ScWireErrorItem[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return raw.length > 0 ? [{ message: raw }] : [];
  if (Array.isArray(raw)) {
    if (
      raw.length === 2 &&
      typeof raw[0] === 'number' &&
      Number.isInteger(raw[0]) &&
      raw[0] >= 0 &&
      !Number.isInteger(raw[1])
    ) {
      return parseErrorEntries(raw);
    }
    const out: ScWireErrorItem[] = [];
    for (const item of raw) out.push(...parseErrorEntries(item));
    return out;
  }
  return parseErrorEntries(raw);
}

/* ----------------------------------------------------- Shifted Batch Realignment */

/**
 * Compensates for `sc_memory_handle_link_contemt_json_action.cpp:60-73` omitting failed batch items
 * from `responsePayload` (which shifts subsequent indices) while reporting failed indices in `errors[].ref`.
 */
export function realignShiftedBatchPayload<TRaw, TOut>(
  requestCount: number,
  compactPayload: readonly TRaw[],
  errors: readonly ScWireErrorItem[],
  status: boolean,
  convert: (raw: TRaw, index: number) => TOut,
): ScBatchItemOutcome<TOut>[] {
  const errorByRef = new Map<number, string[]>();
  const globalErrors: string[] = [];

  for (const err of errors) {
    if (err.ref !== undefined && Number.isInteger(err.ref) && err.ref >= 0 && err.ref < requestCount) {
      let list = errorByRef.get(err.ref);
      if (list === undefined) {
        list = [];
        errorByRef.set(err.ref, list);
      }
      list.push(err.message);
    } else {
      globalErrors.push(err.message);
    }
  }

  const fallbackError =
    globalErrors.length > 0
      ? globalErrors.join('; ')
      : !status
        ? 'sc-server content action failed with status=false'
        : 'Missing server response payload item';

  const expectedCompactLen = requestCount - errorByRef.size;
  const isUnshifted = errorByRef.size > 0 && compactPayload.length === requestCount;
  const isAmbiguous = !isUnshifted && compactPayload.length > 0 && compactPayload.length !== expectedCompactLen;
  const hasUnattributedFailure = globalErrors.length > 0 || (errorByRef.size === 0 && !status);
  const alignmentError = isAmbiguous
    ? `Ambiguous content batch payload length (${compactPayload.length}) for ${requestCount} requests with ${errorByRef.size} ref error(s)`
    : fallbackError;

  const outcomes: ScBatchItemOutcome<TOut>[] = [];
  let cursor = 0;

  for (let i = 0; i < requestCount; i++) {
    const refErrors = errorByRef.get(i);
    if (refErrors !== undefined) {
      outcomes.push({ ok: false, error: refErrors.join('; ') });
      continue;
    }
    if (isAmbiguous || hasUnattributedFailure) {
      outcomes.push({ ok: false, error: alignmentError });
      continue;
    }
    const rawIdx = isUnshifted ? i : cursor++;
    if (rawIdx < compactPayload.length) {
      const rawItem = compactPayload[rawIdx]!;
      try {
        outcomes.push({ ok: true, value: convert(rawItem, i) });
      } catch (err) {
        outcomes.push({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      outcomes.push({ ok: false, error: fallbackError });
    }
  }

  return outcomes;
}

/* ----------------------------------------------------- Construction & Content Serialization */

function assertConnectorEndpoint(endpoint: ScConnectorEndpointRef, currentIndex: number, role: 'src' | 'trg'): void {
  if (endpoint.type === 'ref') {
    if (!Number.isInteger(endpoint.value) || endpoint.value < 0 || endpoint.value >= currentIndex) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `create_elements[${currentIndex}].${role} ref ${String(endpoint.value)} must be an integer strictly < ${currentIndex}`,
        { action: 'create_elements' },
      );
    }
    return;
  }
  if (!Number.isInteger(endpoint.value) || endpoint.value <= 0) {
    throw new ScServerError(
      'VALIDATION_ERROR',
      `create_elements[${currentIndex}].${role} addr must be a positive integer, got ${String(endpoint.value)}`,
      { action: 'create_elements' },
    );
  }
}

function serializeLinkContentValue(
  content: string | number,
  contentTypeCode: ScLinkContentTypeCode,
  context: string,
): string {
  if (contentTypeCode === SC_LINK_CONTENT_TYPE.Float) {
    if (typeof content !== 'number') {
      throw new ScServerError('VALIDATION_ERROR', `${context} float content must be a number`);
    }
    return formatJsonFloatLiteral(content);
  }
  if (contentTypeCode === SC_LINK_CONTENT_TYPE.Int) {
    if (typeof content !== 'number' || !Number.isSafeInteger(content)) {
      throw new ScServerError('VALIDATION_ERROR', `${context} int content must be a safe integer`);
    }
    return JSON.stringify(content);
  }
  if (typeof content !== 'string') {
    throw new ScServerError('VALIDATION_ERROR', `${context} string/binary content must be a string`);
  }
  return JSON.stringify(content);
}

/**
 * Validates and serializes a `create_elements` payload to exact JSON text.
 * Emits `5.0` for integer-valued float links (required because `sc-server` switches on JSON number type)
 * and rejects invalid `ScType` bitmasks or forward/self `"ref"` indices before network I/O.
 */
export function serializeCreateElementsPayload(items: readonly ScConstructionItem[]): string {
  const parts: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const bits = unwrapScTypeBits(item.type);
    if (!isValidScTypeBits(bits)) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `create_elements[${i}] has invalid ScType bitmask 0x${bits.toString(16)}`,
        { action: 'create_elements' },
      );
    }
    const scType = new ScType(bits);

    if (item.el === 'node') {
      if (!scType.isNode() || scType.isLink()) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `create_elements[${i}] el="node" requires a non-link node ScType, got 0x${bits.toString(16)}`,
          { action: 'create_elements' },
        );
      }
      parts.push(`{"el":"node","type":${bits}}`);
      continue;
    }

    if (item.el === 'link') {
      if (!scType.isLink()) {
        throw new ScServerError(
          'VALIDATION_ERROR',
          `create_elements[${i}] el="link" requires a link ScType, got 0x${bits.toString(16)}`,
          { action: 'create_elements' },
        );
      }
      const code = toLinkContentTypeCode(item.contentType);
      const contentJson = serializeLinkContentValue(item.content, code, `create_elements[${i}]`);
      parts.push(`{"el":"link","type":${bits},"content":${contentJson},"content_type":${code}}`);
      continue;
    }

    if (!scType.isConnector()) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `create_elements[${i}] el="edge" requires a connector ScType, got 0x${bits.toString(16)}`,
        { action: 'create_elements' },
      );
    }
    assertConnectorEndpoint(item.src, i, 'src');
    assertConnectorEndpoint(item.trg, i, 'trg');
    const srcJson = `{"type":${JSON.stringify(item.src.type)},"value":${item.src.value}}`;
    const trgJson = `{"type":${JSON.stringify(item.trg.type)},"value":${item.trg.value}}`;
    parts.push(`{"el":"edge","type":${bits},"src":${srcJson},"trg":${trgJson}}`);
  }

  return `[${parts.join(',')}]`;
}

/**
 * Validates and serializes a `content: set` batch payload to exact JSON text, emitting `5.0`
 * for integer-valued `float` values so `sc-server`'s `data.is_number_float()` check succeeds.
 */
export function serializeSetLinkContentsPayload(items: readonly ScSetLinkContentItem[]): string {
  const parts: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (!Number.isInteger(item.addr) || item.addr <= 0) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `content[set][${i}].addr must be a positive integer, got ${String(item.addr)}`,
        { action: 'content' },
      );
    }
    const code = toLinkContentTypeCode(item.type);
    const dataJson = serializeLinkContentValue(item.data, code, `content[set][${i}]`);
    parts.push(`{"command":"set","type":${JSON.stringify(item.type)},"data":${dataJson},"addr":${item.addr}}`);
  }

  return `[${parts.join(',')}]`;
}

/* ----------------------------------------------------- Template Wire Encoding */

function encodeTemplateTripleItem(item: ScTemplateTripleItem): Record<string, string | number> {
  const hasAlias = item.alias !== undefined && item.alias.length > 0;
  if (item.type === 'addr') {
    if (!Number.isInteger(item.value) || item.value <= 0) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `Template addr must be a positive integer, got ${String(item.value)}`,
      );
    }
    return hasAlias ? { type: 'addr', value: item.value, alias: item.alias! } : { type: 'addr', value: item.value };
  }
  if (item.type === 'type') {
    const bits = unwrapScTypeBits(item.value);
    if (bits !== SC_TYPE_UNKNOWN && !isValidScTypeBits(bits)) {
      throw new ScServerError('VALIDATION_ERROR', `Template ScType bitmask 0x${bits.toString(16)} is invalid`);
    }
    return hasAlias ? { type: 'type', value: bits, alias: item.alias! } : { type: 'type', value: bits };
  }
  if (item.value.length === 0) {
    throw new ScServerError('VALIDATION_ERROR', 'Template alias reference must be non-empty');
  }
  return hasAlias ? { type: 'alias', value: item.value, alias: item.alias! } : { type: 'alias', value: item.value };
}

/** Encodes a `ScTemplateInput` and optional `params` into the exact `sc-server` wire payload. */
export function encodeTemplatePayload(
  template: ScTemplateInput,
  params?: ScTemplateParams,
): { readonly templ: unknown; readonly params: Record<string, number | string> } {
  const wireParams: Record<string, number | string> = {};
  if (params !== undefined) {
    for (const [key, value] of Object.entries(params)) {
      if (key.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', 'Template param key must be non-empty');
      }
      if (typeof value === 'number' && (!Number.isInteger(value) || value <= 0)) {
        throw new ScServerError('VALIDATION_ERROR', `Template param "${key}" addr must be a positive integer`);
      }
      if (typeof value === 'string' && value.length === 0) {
        throw new ScServerError('VALIDATION_ERROR', `Template param "${key}" idtf must be non-empty`);
      }
      wireParams[key] = value;
    }
  }

  if (template.kind === 'addr') {
    if (!Number.isInteger(template.addr) || template.addr <= 0) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `Template addr must be a positive integer, got ${String(template.addr)}`,
      );
    }
    return { templ: { type: 'addr', value: template.addr }, params: wireParams };
  }

  if (template.kind === 'idtf') {
    if (template.idtf.length === 0) {
      throw new ScServerError('VALIDATION_ERROR', 'Template idtf must be non-empty');
    }
    return { templ: { type: 'idtf', value: template.idtf }, params: wireParams };
  }

  if (template.kind === 'scs') {
    if (template.scs.trim().length === 0) {
      throw new ScServerError('VALIDATION_ERROR', 'Template SCs text must be non-empty');
    }
    return { templ: template.scs, params: wireParams };
  }

  const encodedTriples = template.triples.map(([src, connector, trg]) => [
    encodeTemplateTripleItem(src),
    encodeTemplateTripleItem(connector),
    encodeTemplateTripleItem(trg),
  ]);
  return { templ: encodedTriples, params: wireParams };
}

/* ----------------------------------------------------- Response Validators & Parsers */

/** Asserts that `response` succeeded (`errors.length === 0 && status === true`), throwing `RPC_ERROR` otherwise. */
export function assertRpcSuccess(action: ScWireAction, response: ScRpcResponse<unknown>): void {
  if (response.errors.length > 0) {
    const summary = response.errors
      .map((e) => (e.ref !== undefined ? `[#${e.ref}] ${e.message}` : e.message))
      .join('; ');
    throw new ScServerError('RPC_ERROR', `sc-server "${action}" error: ${summary}`, {
      action,
      errors: response.errors,
    });
  }
  if (!response.status) {
    throw new ScServerError('RPC_ERROR', `sc-server "${action}" failed with status=false`, { action });
  }
}

/** Validates and normalizes one `{ value, type }` item from a `content: get` response. */
export function parseLinkContentResult(raw: unknown, index: number): ScLinkContentValue {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ScServerError('PROTOCOL_ERROR', `content[get][${index}] expected object`, { action: 'content' });
  }
  const record = raw as Record<string, unknown>;
  const rawType = record['type'];
  const rawValue = record['value'];
  if (typeof rawType !== 'string' || !VALID_CONTENT_KINDS.has(rawType)) {
    throw new ScServerError('PROTOCOL_ERROR', `content[get][${index}] invalid type "${String(rawType)}"`, {
      action: 'content',
    });
  }
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    throw new ScServerError('PROTOCOL_ERROR', `content[get][${index}] value must be string or number`, {
      action: 'content',
    });
  }
  return { type: rawType as ScLinkContentKind, value: rawValue };
}

/** Validates and parses a template `aliases` record mapping alias names to column indices. */
export function parseAliasesMap(raw: unknown, action: ScWireAction): Record<string, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ScServerError('PROTOCOL_ERROR', `"${action}" response is missing aliases map`, { action });
  }
  const out: Record<string, number> = {};
  for (const [alias, idx] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
      throw new ScServerError('PROTOCOL_ERROR', `"${action}" alias "${alias}" has invalid index ${String(idx)}`, {
        action,
      });
    }
    out[alias] = idx;
  }
  return out;
}

/** Validates and parses a numeric array of non-negative integer `ScAddr` / bitmask values. */
export function parseAddrRow(raw: unknown, action: ScWireAction): ScAddr[] {
  if (!Array.isArray(raw)) {
    throw new ScServerError('PROTOCOL_ERROR', `"${action}" expected numeric ScAddr array`, { action });
  }
  const out: ScAddr[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) {
      throw new ScServerError('PROTOCOL_ERROR', `"${action}" received invalid ScAddr ${String(item)}`, { action });
    }
    out.push(item);
  }
  return out;
}
