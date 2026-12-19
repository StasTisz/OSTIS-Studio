/*
 * Lightweight, zero-dependency, XSS-safe Markdown parser for the built-in OSTIS 0.10
 * specification tab (`docs/ostis-0.10-spec.md`). Supports headings with stable slugs,
 * paragraphs, ordered/unordered lists, blockquotes, GFM tables (preserving `|` inside
 * inline backticks like `-|>` and escaped `\|`), and fenced code blocks with an optional
 * `invalid` marker for counter-examples.
 */

/** Inline AST node parsed inside headings, paragraphs, list items, and table cells. */
export type InlineNode =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'code'; readonly value: string }
  | { readonly kind: 'strong'; readonly value: string }
  | { readonly kind: 'em'; readonly value: string }
  | { readonly kind: 'link'; readonly label: string; readonly href: string }
  | { readonly kind: 'glyph'; readonly glyphId: string; readonly alt: string };

/** Table-of-contents heading entry extracted from `docs/ostis-0.10-spec.md`. */
export interface SpecHeading {
  readonly level: 1 | 2 | 3 | 4;
  readonly text: string;
  readonly slug: string;
}

/** Extracted fenced `scs` code snippet, flagging intentional `invalid` counter-examples. */
export interface ScsCodeBlock {
  readonly index: number;
  readonly lang: string;
  readonly invalid: boolean;
  readonly code: string;
}

/** Block-level AST node produced by `parseSpecMarkdown`. */
export type MarkdownBlock =
  | {
      readonly kind: 'heading';
      readonly level: 1 | 2 | 3 | 4;
      readonly slug: string;
      readonly inlines: readonly InlineNode[];
    }
  | { readonly kind: 'paragraph'; readonly inlines: readonly InlineNode[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly (readonly InlineNode[])[] }
  | { readonly kind: 'blockquote'; readonly inlines: readonly InlineNode[] }
  | {
      readonly kind: 'table';
      readonly headers: readonly (readonly InlineNode[])[];
      readonly rows: readonly (readonly (readonly InlineNode[])[])[];
    }
  | {
      readonly kind: 'code';
      readonly lang: string;
      readonly invalid: boolean;
      readonly code: string;
      readonly index: number;
    };

/** Complete parsed specification document containing headings for TOC navigation and renderable blocks. */
export interface ParsedMarkdown {
  readonly headings: readonly SpecHeading[];
  readonly blocks: readonly MarkdownBlock[];
}

/** Converts a Markdown heading string into a stable URL/scroll anchor slug. */
export function slugifyHeading(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[`*_~()[\]{}<>.,:;!?'"/\\|+*=&#]+/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
  return cleaned.length > 0 ? cleaned : 'section';
}

function isSafeHttpsUrl(href: string): boolean {
  return /^https?:\/\//i.test(href.trim());
}

function parseGlyphPath(src: string): string | null {
  const match = /^glyphs\/([a-z0-9_]+)\.svg$/i.exec(src.trim());
  return match !== null ? match[1]! : null;
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function findClosingParen(text: string, openIdx: number): number {
  let depth = 1;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n') return -1;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingEmphasis(text: string, openIdx: number): number {
  if (openIdx > 0 && WORD_CHAR_RE.test(text[openIdx - 1]!)) return -1;
  const next = text[openIdx + 1];
  if (next === undefined || /\s/.test(next) || next === '_') return -1;
  for (let i = openIdx + 2; i < text.length; i++) {
    if (text[i] !== '_') continue;
    const prev = text[i - 1]!;
    const after = text[i + 1];
    if (!/\s/.test(prev) && (after === undefined || !WORD_CHAR_RE.test(after))) {
      return i;
    }
  }
  return -1;
}

/** Parses inline `` `code` ``, `**strong**`, `_em_`, `![alt](glyphs/id.svg)`, and `[label](https://...)`. */
export function parseInlineMarkdown(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let cursor = 0;

  const pushText = (slice: string): void => {
    if (slice.length === 0) return;
    const prev = nodes[nodes.length - 1];
    if (prev?.kind === 'text') {
      nodes[nodes.length - 1] = { kind: 'text', value: prev.value + slice };
    } else {
      nodes.push({ kind: 'text', value: slice });
    }
  };

  while (cursor < text.length) {
    const ch = text[cursor]!;

    if (ch === '\\' && cursor + 1 < text.length) {
      pushText(text[cursor + 1]!);
      cursor += 2;
      continue;
    }

    if (ch === '`') {
      const end = text.indexOf('`', cursor + 1);
      if (end !== -1) {
        nodes.push({ kind: 'code', value: text.slice(cursor + 1, end) });
        cursor = end + 1;
        continue;
      }
    }

    if (ch === '*' && text[cursor + 1] === '*') {
      const end = text.indexOf('**', cursor + 2);
      if (end !== -1) {
        nodes.push({ kind: 'strong', value: text.slice(cursor + 2, end) });
        cursor = end + 2;
        continue;
      }
    }

    if (ch === '_') {
      const end = findClosingEmphasis(text, cursor);
      if (end !== -1) {
        nodes.push({ kind: 'em', value: text.slice(cursor + 1, end) });
        cursor = end + 1;
        continue;
      }
    }

    if (ch === '!' && text[cursor + 1] === '[') {
      const closeBracket = text.indexOf(']', cursor + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          const alt = text.slice(cursor + 2, closeBracket);
          const src = text.slice(closeBracket + 2, closeParen).trim();
          const glyphId = parseGlyphPath(src);
          if (glyphId !== null) {
            nodes.push({ kind: 'glyph', glyphId, alt });
          } else {
            pushText(alt);
          }
          cursor = closeParen + 1;
          continue;
        }
      }
    }

    if (ch === '[') {
      const closeBracket = text.indexOf(']', cursor + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          const label = text.slice(cursor + 1, closeBracket);
          const href = text.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHttpsUrl(href)) {
            nodes.push({ kind: 'link', label, href });
          } else {
            pushText(label);
          }
          cursor = closeParen + 1;
          continue;
        }
      }
    }

    pushText(ch);
    cursor++;
  }

  return nodes;
}

/** Splits a GFM table row while respecting inline `` `...` `` spans and escaped `\|`. */
export function splitTableRowCells(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  let inBackticks = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length && inner[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inBackticks = !inBackticks;
      current += ch;
      continue;
    }
    if (ch === '|' && !inBackticks) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitTableRowCells(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function isListLine(line: string): { ordered: boolean; content: string } | null {
  const ul = /^\s*[-*]\s+(.+)$/.exec(line);
  if (ul !== null) return { ordered: false, content: ul[1]! };
  const ol = /^\s*\d+\.\s+(.+)$/.exec(line);
  if (ol !== null) return { ordered: true, content: ol[1]! };
  return null;
}

/** Parses Markdown specification text into XSS-safe block/inline AST nodes and deduplicated heading slugs. */
export function parseSpecMarkdown(source: string): ParsedMarkdown {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const headings: SpecHeading[] = [];
  const blocks: MarkdownBlock[] = [];
  const slugCounts = new Map<string, number>();
  let codeIndex = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed === '' || isHorizontalRule(line)) {
      i++;
      continue;
    }

    // Fenced code block: ```scs, ````scs, or ```scs invalid
    const fenceOpen = /^(`{3,})(.*)$/.exec(trimmed);
    if (fenceOpen !== null) {
      const fenceLen = fenceOpen[1]!.length;
      const infoTokens = fenceOpen[2]!.trim().split(/\s+/).filter(Boolean);
      const lang = (infoTokens[0] ?? '').toLowerCase();
      const invalid = infoTokens.slice(1).some((tok) => tok.toLowerCase() === 'invalid');
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const closeMatch = /^(`{3,})\s*$/.exec(lines[i]!.trim());
        if (closeMatch !== null && closeMatch[1]!.length >= fenceLen) {
          i++;
          break;
        }
        codeLines.push(lines[i]!);
        i++;
      }
      blocks.push({ kind: 'code', lang, invalid, code: codeLines.join('\n'), index: codeIndex++ });
      continue;
    }

    // Heading: #, ##, ###, ####
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      const level = headingMatch[1]!.length as 1 | 2 | 3 | 4;
      const rawTitle = headingMatch[2]!.trim();
      const baseSlug = slugifyHeading(rawTitle);
      const count = (slugCounts.get(baseSlug) ?? 0) + 1;
      slugCounts.set(baseSlug, count);
      const slug = count === 1 ? baseSlug : `${baseSlug}-${count}`;
      headings.push({ level, text: rawTitle.replace(/`/g, ''), slug });
      blocks.push({ kind: 'heading', level, slug, inlines: parseInlineMarkdown(rawTitle) });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'blockquote', inlines: parseInlineMarkdown(quoteLines.join(' ')) });
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = splitTableRowCells(line).map((cell) => parseInlineMarkdown(cell));
      i += 2; // Skip header + separator
      const rows: (readonly InlineNode[])[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        rows.push(splitTableRowCells(lines[i]!).map((cell) => parseInlineMarkdown(cell)));
        i++;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // List (ordered or unordered)
    const firstList = isListLine(line);
    if (firstList !== null) {
      const ordered = firstList.ordered;
      const items: (readonly InlineNode[])[] = [];
      while (i < lines.length) {
        const cur = isListLine(lines[i]!);
        if (cur === null || cur.ordered !== ordered) break;
        items.push(parseInlineMarkdown(cur.content));
        i++;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrimmed = cur.trim();
      if (
        curTrimmed === '' ||
        /^`{3,}/.test(curTrimmed) ||
        curTrimmed.startsWith('>') ||
        /^(#{1,4})\s+/.test(curTrimmed) ||
        isHorizontalRule(cur) ||
        isListLine(cur) !== null ||
        (curTrimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(curTrimmed);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: 'paragraph', inlines: parseInlineMarkdown(paraLines.join(' ')) });
    }
  }

  return { headings, blocks };
}

/** Extracts every fenced `scs` code block from a parsed specification for testing or live loading. */
export function extractScsCodeBlocks(parsed: ParsedMarkdown): ScsCodeBlock[] {
  const out: ScsCodeBlock[] = [];
  for (const block of parsed.blocks) {
    if (block.kind === 'code' && block.lang === 'scs') {
      out.push({ index: block.index, lang: block.lang, invalid: block.invalid, code: block.code });
    }
  }
  return out;
}

/** Collects every referenced `glyphs/<id>.svg` identifier across a parsed specification for contract validation. */
export function extractGlyphIds(parsed: ParsedMarkdown): string[] {
  const ids: string[] = [];
  const collectInlines = (inlines: readonly InlineNode[]): void => {
    for (const node of inlines) {
      if (node.kind === 'glyph') ids.push(node.glyphId);
    }
  };
  for (const block of parsed.blocks) {
    if (block.kind === 'heading' || block.kind === 'paragraph' || block.kind === 'blockquote') {
      collectInlines(block.inlines);
    } else if (block.kind === 'list') {
      for (const item of block.items) collectInlines(item);
    } else if (block.kind === 'table') {
      for (const cell of block.headers) collectInlines(cell);
      for (const row of block.rows) {
        for (const cell of row) collectInlines(cell);
      }
    }
  }
  return ids;
}
