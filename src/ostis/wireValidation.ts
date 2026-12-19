/*
 * Pure ES2023 wire-protocol validators, constants, and response parsers for `src/ostis/`.
 * Extracted from `wireCodec.ts` / `transportHelpers.ts` to keep every module cleanly <= 500 LOC.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { isValidScTypeBits, ScType } from '../core/scType.ts';
import {
  SC_EVENT_TYPE,
  ScServerError,
  type ScEventCreateSpec,
  type ScKeynodeRequest,
  type ScLinkContentKind,
  type ScLinkContentValue,
  type ScRpcResponse,
  type ScTemplateMatch,
  type ScWireAction,
  type ScWireErrorItem,
} from './types.ts';

/** Maximum unsigned 32-bit `sc-machine` element address (`uint32_t`). */
export const MAX_SC_ADDR = 0xffff_ffff;
/** Signed 32-bit integer minimum supported by `sc-server@0.10.2` int links. */
export const INT32_MIN = -2_147_483_648;
/** Signed 32-bit integer maximum supported by `sc-server@0.10.2` int links. */
export const INT32_MAX = 2_147_483_647;
/** Maximum 32-bit signed timer delay accepted by Node.js and browser `setTimeout` without 1ms overflow. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

const VALID_CONTENT_KINDS = new Set<string>(['int', 'float', 'string', 'binary']);
const VALID_EVENT_TYPES = new Set<string>(Object.values(SC_EVENT_TYPE));
const WIRE_SYSTEM_IDTF_RE = /^[A-Za-z0-9_.-]+$/;
const HAS_ASCII_ALNUM_RE = /[A-Za-z0-9]/;

/* ----------------------------------------------------- Primitive Validators */

/** Unwraps a raw 16-bit `ScType` number or `ScType` instance to its integer bitmask. */
export function unwrapScTypeBits(type: number | ScType): number {
  return typeof type === 'number' ? type : type.value;
}

/** True when `value` is a safe integer within `uint32_t` bounds (`[allowZero ? 0 : 1, 0xffff_ffff]`). */
export function isValidScAddr(value: unknown, allowZero = false): value is ScAddr {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value <= MAX_SC_ADDR
  );
}

/** Throws `VALIDATION_ERROR` if `addr` is outside valid `uint32_t` `ScAddr` bounds. */
export function assertScAddr(addr: number, context: string, action?: ScWireAction, allowZero = false): void {
  if (!isValidScAddr(addr, allowZero)) {
    const kind = allowZero ? 'a uint32 integer in [0, 4294967295]' : 'a positive uint32 integer in [1, 4294967295]';
    throw new ScServerError('VALIDATION_ERROR', `${context} must be ${kind}, got ${String(addr)}`, { action });
  }
}

/** Throws `VALIDATION_ERROR` if `value` cannot be represented losslessly as a 32-bit signed integer. */
export function assertInt32Value(value: number, context: string, action?: ScWireAction): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < INT32_MIN || value > INT32_MAX) {
    throw new ScServerError('VALIDATION_ERROR', `${context} must be a 32-bit signed integer, got ${String(value)}`, {
      action,
    });
  }
}

/** Throws `VALIDATION_ERROR` if `value` overflows or underflows IEEE 754 binary32 (`float`) used by `sc-server`. */
export function assertFloat32Value(value: number, context: string, action?: ScWireAction): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ScServerError('VALIDATION_ERROR', `${context} must be finite, got ${String(value)}`, { action });
  }
  const f32 = Math.fround(value);
  if (!Number.isFinite(f32)) {
    throw new ScServerError('VALIDATION_ERROR', `${context} overflows 32-bit float range: ${String(value)}`, {
      action,
    });
  }
  if (value !== 0 && f32 === 0) {
    throw new ScServerError('VALIDATION_ERROR', `${context} underflows 32-bit float to 0: ${String(value)}`, {
      action,
    });
  }
}

/** Validates a numeric `content: find` query against `sc-server@0.10.2` int32/float32 truncation traps. */
export function assertSearchNumericValue(value: number, context: string): void {
  if (!Number.isFinite(value)) {
    throw new ScServerError('VALIDATION_ERROR', `${context} numeric query must be finite`, { action: 'content' });
  }
  const literal = JSON.stringify(value);
  if (literal.includes('.') || literal.includes('e') || literal.includes('E')) {
    assertFloat32Value(value, `${context} float query`, 'content');
  } else {
    assertInt32Value(value, `${context} integer query`, 'content');
  }
}

/** True when `idtf` is a valid non-empty ASCII system identifier accepted by `sc-server@0.10.2`. */
export function isValidWireSystemIdtf(idtf: string): boolean {
  return idtf.length > 0 && WIRE_SYSTEM_IDTF_RE.test(idtf) && HAS_ASCII_ALNUM_RE.test(idtf);
}

/** True when `check_elements` failed with `sc-machine` `InvalidParams` for a deleted/unallocated `ScAddr`. */
export function isInvalidScAddrCheckError(errors: readonly ScWireErrorItem[]): boolean {
  return errors.length > 0 && errors.every((e) => e.message.includes('InvalidParams'));
}

/** True when a multi-item `content` response failed without per-item `ref` attribution and needs bisection. */
export function isUnattributedBatchFailure(
  requestCount: number,
  response: { readonly status: boolean; readonly payload: unknown; readonly errors: readonly ScWireErrorItem[] },
): boolean {
  if (requestCount <= 1) return false;
  const hasValidRef = response.errors.some(
    (e) => e.ref !== undefined && Number.isInteger(e.ref) && e.ref >= 0 && e.ref < requestCount,
  );
  const emptyOrNullPayload =
    response.payload === null ||
    response.payload === undefined ||
    (Array.isArray(response.payload) && response.payload.length === 0);
  return !hasValidRef && emptyOrNullPayload && (!response.status || response.errors.length > 0);
}

/** Validates and encodes `keynodes` batch requests (`find` / `resolve`) before wire transmission. */
export function validateKeynodeRequests(
  requests: readonly ScKeynodeRequest[],
): Array<
  | { readonly command: 'find'; readonly idtf: string }
  | { readonly command: 'resolve'; readonly idtf: string; readonly elType: number }
> {
  return requests.map((req, i) => {
    if (!isValidWireSystemIdtf(req.idtf)) {
      throw new ScServerError(
        'VALIDATION_ERROR',
        `keynodes[${i}].idtf must be a valid non-empty ASCII system identifier, got ${JSON.stringify(req.idtf)}`,
        { action: 'keynodes' },
      );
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
}

/** Validates `events.create` subscription specs before wire transmission. */
export function validateEventCreateSpecs(
  specs: readonly ScEventCreateSpec[],
): Array<{ readonly type: string; readonly addr: ScAddr }> {
  return specs.map((spec, i) => {
    if (!VALID_EVENT_TYPES.has(spec.type)) {
      throw new ScServerError('VALIDATION_ERROR', `events.create[${i}] invalid event type "${spec.type}"`, {
        action: 'events',
      });
    }
    assertScAddr(spec.addr, `events.create[${i}].addr`, 'events', false);
    return { type: spec.type, addr: spec.addr };
  });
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

/** Validates and parses a numeric array of `uint32_t` `ScAddr` / 16-bit `ScType` values. */
export function parseAddrRow(raw: unknown, action: ScWireAction): ScAddr[] {
  if (!Array.isArray(raw)) {
    throw new ScServerError('PROTOCOL_ERROR', `"${action}" expected numeric ScAddr array`, { action });
  }
  const out: ScAddr[] = [];
  for (const item of raw) {
    if (!isValidScAddr(item, true)) {
      throw new ScServerError('PROTOCOL_ERROR', `"${action}" received invalid ScAddr ${String(item)}`, { action });
    }
    out.push(item);
  }
  return out;
}

/** Validates and parses a `search_template` success payload into `ScTemplateMatch[]`. */
export function parseSearchTemplatePayload(payload: unknown): ScTemplateMatch[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new ScServerError('PROTOCOL_ERROR', 'search_template returned non-object payload', {
      action: 'search_template',
    });
  }
  const record = payload as Record<string, unknown>;
  const aliases = parseAliasesMap(record['aliases'], 'search_template');
  const rawAddrs = record['addrs'];
  if (!Array.isArray(rawAddrs)) {
    throw new ScServerError('PROTOCOL_ERROR', 'search_template payload is missing addrs matrix', {
      action: 'search_template',
    });
  }
  return rawAddrs.map((row) => ({ aliases, addrs: parseAddrRow(row, 'search_template') }));
}

/** Validates and parses a `generate_template` success payload into `ScTemplateMatch | null`. */
export function parseGenerateTemplatePayload(payload: unknown): ScTemplateMatch | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new ScServerError('PROTOCOL_ERROR', 'generate_template returned non-object payload', {
      action: 'generate_template',
    });
  }
  const record = payload as Record<string, unknown>;
  const aliases = parseAliasesMap(record['aliases'], 'generate_template');
  const addrs = parseAddrRow(record['addrs'], 'generate_template');
  return addrs.length === 0 ? null : { aliases, addrs };
}

/** Validates and parses a `string[][]` response matrix of expected batch length. */
export function parseStringMatrixPayload(payload: unknown, expectedLen: number, label: string): string[][] {
  if (!Array.isArray(payload) || payload.length !== expectedLen) {
    throw new ScServerError('PROTOCOL_ERROR', `${label} returned unexpected payload length`, { action: 'content' });
  }
  return payload.map((row) => {
    if (!Array.isArray(row) || row.some((v) => typeof v !== 'string')) {
      throw new ScServerError('PROTOCOL_ERROR', `${label} expected string[][]`, { action: 'content' });
    }
    return row as string[];
  });
}
