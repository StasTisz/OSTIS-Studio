/*
 * Bidirectional `ScgContent` <-> `sc-server@0.10.2` link payload and `nrel_format` codec.
 * Handles 32-bit int bounds, finite floats (delegating `5.0` literal formatting to `wireCodec.ts`),
 * binary/media MIME types (`format_png`, `format_pdf`, etc.), and URL links cleanly in pure ES2023.
 */

import type { ScgContent, ScgContentKind } from '../core/model.ts';
import type { ScLinkContentKind, ScLinkContentValue } from './types.ts';

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const STRICT_INT_RE = /^[+-]?\d+$/;

/** Standard `nrel_format` system identifier for binary/media and structured links. */
export const NREL_FORMAT_IDTF = 'nrel_format';

interface FormatDescriptor {
  readonly formatIdtf: string;
  readonly mimeType: string;
  readonly contentKind: ScgContentKind;
}

const FORMAT_DESCRIPTORS: readonly FormatDescriptor[] = [
  { formatIdtf: 'format_png', mimeType: 'image/png', contentKind: 'data' },
  { formatIdtf: 'format_jpeg', mimeType: 'image/jpeg', contentKind: 'data' },
  { formatIdtf: 'format_jpg', mimeType: 'image/jpeg', contentKind: 'data' },
  { formatIdtf: 'format_gif', mimeType: 'image/gif', contentKind: 'data' },
  { formatIdtf: 'format_webp', mimeType: 'image/webp', contentKind: 'data' },
  { formatIdtf: 'format_svg', mimeType: 'image/svg+xml', contentKind: 'data' },
  { formatIdtf: 'format_mp3', mimeType: 'audio/mpeg', contentKind: 'data' },
  { formatIdtf: 'format_wav', mimeType: 'audio/wav', contentKind: 'data' },
  { formatIdtf: 'format_ogg', mimeType: 'audio/ogg', contentKind: 'data' },
  { formatIdtf: 'format_pdf', mimeType: 'application/pdf', contentKind: 'data' },
  { formatIdtf: 'format_bin', mimeType: 'application/octet-stream', contentKind: 'data' },
  { formatIdtf: 'format_binary', mimeType: 'application/octet-stream', contentKind: 'data' },
  { formatIdtf: 'format_url', mimeType: 'text/uri-list', contentKind: 'url' },
  { formatIdtf: 'format_html', mimeType: 'text/html', contentKind: 'string' },
  { formatIdtf: 'format_json', mimeType: 'application/json', contentKind: 'string' },
  { formatIdtf: 'format_scs', mimeType: 'text/scs', contentKind: 'string' },
  { formatIdtf: 'format_txt', mimeType: 'text/plain', contentKind: 'string' },
];

const DESCRIPTOR_BY_FORMAT_IDTF = new Map<string, FormatDescriptor>(
  FORMAT_DESCRIPTORS.map((desc) => [desc.formatIdtf, desc]),
);

/** True when `formatIdtf` is a built-in format supported losslessly by `decodeWireLinkContent`. */
export function isSupportedFormatIdtf(formatIdtf: string): boolean {
  return DESCRIPTOR_BY_FORMAT_IDTF.has(formatIdtf);
}

const FORMAT_IDTF_BY_MIME = new Map<string, string>();
for (const desc of FORMAT_DESCRIPTORS) {
  if (!FORMAT_IDTF_BY_MIME.has(desc.mimeType)) {
    FORMAT_IDTF_BY_MIME.set(desc.mimeType, desc.formatIdtf);
  }
}

/** Encoded wire link payload ready for `create_elements` or `content: set`. */
export interface EncodedWireLinkContent {
  readonly wireType: ScLinkContentKind;
  readonly wireValue: string | number;
  /** Optional `format_*` keynode to attach via `nrel_format` (e.g. `format_png`, `format_url`). */
  readonly formatIdtf?: string;
  readonly warning?: string;
}

/** Resolves the canonical OSTIS `format_*` keynode for a given `ScgContent`, if one should be attached. */
export function resolveFormatIdtfForContent(content: ScgContent | undefined): string | undefined {
  if (content === undefined || content.kind === 'empty' || content.kind === 'int' || content.kind === 'real') {
    return undefined;
  }
  if (content.kind === 'url') {
    return 'format_url';
  }
  const normalizedMime = content.mimeType.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (content.kind === 'data') {
    return FORMAT_IDTF_BY_MIME.get(normalizedMime) ?? 'format_bin';
  }
  // Plain text links do not need redundant `nrel_format` noise unless carrying a richer MIME format.
  if (normalizedMime === 'text/html') return 'format_html';
  if (normalizedMime === 'application/json') return 'format_json';
  if (normalizedMime === 'text/scs') return 'format_scs';
  return undefined;
}

/** Encodes an `ScgContent` payload into wire `sc-server` link fields plus optional `format_*` keynode. */
export function encodeScgContentForWire(content: ScgContent | undefined, elementId: string): EncodedWireLinkContent {
  if (content === undefined || content.kind === 'empty') {
    return { wireType: 'string', wireValue: '' };
  }

  if (content.kind === 'int') {
    const trimmed = content.data.trim();
    if (STRICT_INT_RE.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed >= INT32_MIN && parsed <= INT32_MAX) {
        return { wireType: 'int', wireValue: parsed };
      }
    }
    return {
      wireType: 'string',
      wireValue: content.data,
      warning: `Element "${elementId}": int content "${content.data}" is outside 32-bit integer range; stored as string`,
    };
  }

  if (content.kind === 'real') {
    const trimmed = content.data.trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      const f32 = Math.fround(parsed);
      if (Number.isFinite(parsed) && Number.isFinite(f32) && (parsed === 0 || f32 !== 0)) {
        return { wireType: 'float', wireValue: parsed };
      }
    }
    return {
      wireType: 'string',
      wireValue: content.data,
      warning: `Element "${elementId}": real content "${content.data}" is not a representable 32-bit float; stored as string`,
    };
  }

  if (content.kind === 'data') {
    return {
      wireType: 'binary',
      wireValue: content.data,
      formatIdtf: resolveFormatIdtfForContent(content),
    };
  }

  if (content.kind === 'url') {
    return {
      wireType: 'string',
      wireValue: content.data,
      formatIdtf: 'format_url',
    };
  }

  const formatIdtf = resolveFormatIdtfForContent(content);
  return {
    wireType: 'string',
    wireValue: content.data,
    ...(formatIdtf !== undefined ? { formatIdtf } : {}),
  };
}

/**
 * Decodes a `content: get` wire value (plus optional `nrel_format` system idtf) into `ScgContent`.
 * Compensates for `sc-server` returning binary link payloads with wire `type: "string"`.
 */
export function decodeWireLinkContent(wire: ScLinkContentValue | undefined, formatIdtf?: string): ScgContent {
  if (wire === undefined) {
    return { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' };
  }

  if (wire.type === 'int') {
    return {
      kind: 'int',
      mimeType: 'content/term',
      fileName: '',
      visible: true,
      data: String(wire.value),
    };
  }

  if (wire.type === 'float') {
    return {
      kind: 'real',
      mimeType: 'content/term',
      fileName: '',
      visible: true,
      data: String(wire.value),
    };
  }

  const rawText = String(wire.value);
  if (wire.type === 'binary') {
    const desc = formatIdtf !== undefined ? DESCRIPTOR_BY_FORMAT_IDTF.get(formatIdtf) : undefined;
    return {
      kind: 'data',
      mimeType: desc?.contentKind === 'data' ? desc.mimeType : 'application/octet-stream',
      fileName: '',
      visible: true,
      data: rawText,
    };
  }

  if (formatIdtf !== undefined) {
    const desc = DESCRIPTOR_BY_FORMAT_IDTF.get(formatIdtf);
    if (desc !== undefined) {
      return {
        kind: desc.contentKind,
        mimeType: desc.mimeType,
        fileName: '',
        visible: true,
        data: rawText,
      };
    }
  }

  return {
    kind: 'string',
    mimeType: 'text/plain',
    fileName: '',
    visible: true,
    data: rawText,
  };
}

/** Returns `true` when two `ScgContent` payloads represent different wire link data (ignoring `visible`/`fileName`). */
export function wireLinkContentChanged(
  prev: ScgContent | undefined,
  next: ScgContent | undefined,
  elementId: string,
): boolean {
  const a = encodeScgContentForWire(prev, elementId);
  const b = encodeScgContentForWire(next, elementId);
  return a.wireType !== b.wireType || !Object.is(a.wireValue, b.wireValue);
}

/** Returns a blank non-link `ScgContent` descriptor. */
export function createEmptyScgContent(): ScgContent {
  return { kind: 'empty', mimeType: '', fileName: '', visible: false, data: '' };
}
