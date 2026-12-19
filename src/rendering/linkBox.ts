/*
 * Pure-ES2023 `sc-link` card sizing, binary media data URL helpers, and code-point-safe
 * text wrapping (kept headless without Canvas `measureText`).
 */

import type { ScgNode } from '../core/model.ts';

/** Minimum width (scene px) of a visible text `sc-link` card. */
export const LINK_MIN_WIDTH = 44;
/** Maximum width (scene px) of a visible text `sc-link` card before wrapping. */
export const LINK_MAX_WIDTH = 220;
/** Minimum height (scene px) of a visible text `sc-link` card. */
export const LINK_MIN_HEIGHT = 28;
/** Horizontal padding (scene px) inside a visible `sc-link` card. */
export const LINK_PADDING_X = 10;
/** Vertical padding (scene px) inside a visible `sc-link` card. */
export const LINK_PADDING_Y = 6;
/** Fixed width (scene px) of an embedded `image/*` `sc-link` preview card. */
export const IMAGE_CARD_WIDTH = 132;
/** Fixed height (scene px) of an embedded `image/*` `sc-link` preview card. */
export const IMAGE_CARD_HEIGHT = 92;

const LINK_CHAR_WIDTH = 7.2;
const LINK_LINE_HEIGHT = 16;
const LINK_MAX_LINES = 4;
const LINK_MAX_CHARS_PER_LINE = 28;

/** Measured dimensions and wrapped text lines for a visible `sc-link` card. */
export interface LinkBox {
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
}

/** True when `node` carries non-empty content and has its card visibility flag enabled. */
export function isVisibleLink(node: ScgNode): boolean {
  return node.content.kind !== 'empty' && node.content.visible;
}

const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/** True when a valid MIME type string belongs to the `image/*` media family. */
export function isImageMimeType(mimeType: string): boolean {
  const trimmed = mimeType.trim();
  return MIME_TYPE_RE.test(trimmed) && trimmed.toLowerCase().startsWith('image/');
}

/** Builds a `data:<mime>;base64,...` URI for binary `sc-link` nodes, or `undefined` if non-binary/empty. */
export function buildContentDataUrl(node: ScgNode): string | undefined {
  if (node.content.kind !== 'data') return undefined;
  const cleaned = node.content.data.replace(/\s+/g, '');
  if (cleaned.length === 0) return undefined;
  const rawMime = node.content.mimeType.trim();
  const mime = MIME_TYPE_RE.test(rawMime) ? rawMime : 'application/octet-stream';
  return `data:${mime};base64,${cleaned}`;
}

/** True when `node` holds a non-empty base64 `image/*` payload renderable as an image card. */
export function isRenderableImageNode(node: ScgNode): boolean {
  return (
    node.content.kind === 'data' &&
    isImageMimeType(node.content.mimeType) &&
    node.content.data.replace(/\s+/g, '').length > 0
  );
}

function binaryFallbackLabel(node: ScgNode): string {
  const name = node.content.fileName.trim();
  const mime = node.content.mimeType.trim().toLowerCase();
  if (name.length > 0) return mime.startsWith('audio/') ? `[audio] ${name}` : name;
  if (mime.startsWith('image/')) return '[image]';
  if (mime.startsWith('audio/')) return '[audio]';
  return '[binary]';
}

/**
 * Estimates display lines and bounding size of a visible `sc-link` card in pure ES2023
 * (without Canvas `measureText` so layout and hit-testing remain headless).
 */
export function estimateLinkBox(node: ScgNode): LinkBox {
  if (isRenderableImageNode(node)) {
    return {
      width: IMAGE_CARD_WIDTH,
      height: IMAGE_CARD_HEIGHT,
      lines: [node.content.fileName.trim() || '[image]'],
    };
  }
  const raw = node.content.kind === 'data' ? binaryFallbackLabel(node) : node.content.data.trim();
  const text = raw.length > 0 ? raw : ' ';
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const lines: string[][] = [];
  let truncated = false;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    if (lines.length >= LINK_MAX_LINES) {
      truncated = true;
      break;
    }
    const chars = Array.from(rawLines[lineIdx]!);
    if (chars.length === 0) {
      lines.push([]);
      continue;
    }
    let offset = 0;
    while (offset < chars.length) {
      if (lines.length >= LINK_MAX_LINES) {
        truncated = true;
        break;
      }
      const remaining = chars.length - offset;
      if (remaining <= LINK_MAX_CHARS_PER_LINE) {
        lines.push(chars.slice(offset));
        offset = chars.length;
      } else if (lines.length === LINK_MAX_LINES - 1) {
        lines.push([...chars.slice(offset, offset + LINK_MAX_CHARS_PER_LINE - 1), '…']);
        offset = chars.length;
        truncated = true;
      } else {
        lines.push(chars.slice(offset, offset + LINK_MAX_CHARS_PER_LINE));
        offset += LINK_MAX_CHARS_PER_LINE;
      }
    }
  }

  if (truncated && lines.length === LINK_MAX_LINES) {
    const last = lines[LINK_MAX_LINES - 1]!;
    if (last[last.length - 1] !== '…') {
      lines[LINK_MAX_LINES - 1] = [...last.slice(0, Math.max(0, LINK_MAX_CHARS_PER_LINE - 1)), '…'];
    }
  }

  const finalLines = lines.map((chars) => chars.join(''));
  let maxChars = 1;
  for (const chars of lines) {
    if (chars.length > maxChars) maxChars = chars.length;
  }

  const width = Math.min(
    LINK_MAX_WIDTH,
    Math.max(LINK_MIN_WIDTH, Math.ceil(maxChars * LINK_CHAR_WIDTH + LINK_PADDING_X * 2)),
  );
  const height = Math.max(LINK_MIN_HEIGHT, finalLines.length * LINK_LINE_HEIGHT + LINK_PADDING_Y * 2);
  return { width, height, lines: finalLines };
}
