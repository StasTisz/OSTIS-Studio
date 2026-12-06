/*
 * Open non-destructive SCg visual projection schema (`@ostis-studio-layout:v1`) embedded inside
 * trailing SCs block comments (`/* @ostis-studio-layout:v1 ... *\/`). Pure ES2023 without DOM
 * dependencies; silently degrades to `undefined` on malformed JSON or unknown layout versions.
 */

export const OSTIS_LAYOUT_MARKER = '@ostis-studio-layout:v1';
export const OSTIS_LAYOUT_VERSION = 1;

export interface LayoutPoint {
  readonly x: number;
  readonly y: number;
}

export interface LayoutNodeEntry {
  readonly x: number;
  readonly y: number;
  readonly aliases?: readonly LayoutPoint[];
}

export interface LayoutBusEntry {
  readonly owner: string;
  readonly aliasIndex?: number;
  readonly points: readonly LayoutPoint[];
}

export interface LayoutEdgeEntry {
  readonly points?: readonly LayoutPoint[];
  readonly beginDot?: number;
  readonly endDot?: number;
  readonly beginAlias?: number;
  readonly endAlias?: number;
  readonly beginBus?: number;
  readonly endBus?: number;
}

export interface LayoutContourEntry {
  readonly points: readonly LayoutPoint[];
}

export interface ScsLayoutBlockV1 {
  readonly version: 1;
  readonly foldMainIdtf?: boolean;
  readonly nodes: Readonly<Record<string, LayoutNodeEntry>>;
  readonly buses?: readonly LayoutBusEntry[];
  readonly edges?: Readonly<Record<string, LayoutEdgeEntry>>;
  readonly contours?: Readonly<Record<string, LayoutContourEntry>>;
}

export function roundCoord(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

export function roundPoint(pt: LayoutPoint): LayoutPoint {
  return { x: roundCoord(pt.x), y: roundCoord(pt.y) };
}

export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildScopedKey(scopeKey: string, localKey: string): string {
  return scopeKey.length > 0 ? `${scopeKey}::${localKey}` : localKey;
}

export function buildLinkLocalKey(isUrl: boolean, isConst: boolean, data: string): string {
  return `link:${isUrl ? 'u' : 't'}:${isConst ? 'c' : 'v'}:${fnv1aHex(data)}`;
}

export function buildSetLocalKey(sortedMemberKeys: readonly string[]): string {
  return `set:${fnv1aHex(sortedMemberKeys.join('\0'))}`;
}

export function buildAnonLocalKey(scType: number, sortedIncidentTokens: readonly string[]): string {
  return `anon:0x${scType.toString(16)}:${fnv1aHex(sortedIncidentTokens.join('|'))}`;
}

export function buildEdgeSemanticKey(
  scopeKey: string,
  srcKey: string,
  dstKey: string,
  scType: number,
  sortedAttrs: readonly string[],
  occ: number,
): string {
  return `${scopeKey}|${srcKey}|${dstKey}|0x${scType.toString(16)}|${sortedAttrs.join(',')}|${occ}`;
}

export function buildAttrEdgeKey(targetEdgeKey: string, attrNodeKey: string, occ: number): string {
  return `attr:${targetEdgeKey}|${attrNodeKey}|${occ}`;
}

export function allocUniqueKey(counts: Map<string, number>, baseKey: string): string {
  const n = (counts.get(baseKey) ?? 0) + 1;
  counts.set(baseKey, n);
  return n === 1 ? baseKey : `${baseKey}#${n}`;
}

function escapeBlockCommentPayload(json: string): string {
  // Neutralize any literal `*/` inside JSON strings so sc-machine block comments stay valid.
  return json.replaceAll('*/', '*\\/');
}

function sortRecordEntries<T>(record: Readonly<Record<string, T>>): [string, T][] {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function formatScsLayoutComment(block: ScsLayoutBlockV1): string {
  const lines: string[] = ['{', `  "version": ${block.version},`];
  if (block.foldMainIdtf !== undefined) {
    lines.push(`  "foldMainIdtf": ${JSON.stringify(block.foldMainIdtf)},`);
  }

  const optionalSections: { key: string; rows: string[] }[] = [];
  if (block.contours !== undefined) {
    const entries = sortRecordEntries(block.contours);
    if (entries.length > 0) {
      optionalSections.push({
        key: 'contours',
        rows: entries.map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`),
      });
    }
  }
  if (block.buses !== undefined && block.buses.length > 0) {
    optionalSections.push({
      key: 'buses',
      rows: block.buses.map((b) => `    ${JSON.stringify(b)}`),
    });
  }
  if (block.edges !== undefined) {
    const entries = sortRecordEntries(block.edges);
    if (entries.length > 0) {
      optionalSections.push({
        key: 'edges',
        rows: entries.map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`),
      });
    }
  }

  const nodeEntries = sortRecordEntries(block.nodes);
  const nodesSuffix = optionalSections.length > 0 ? ',' : '';
  if (nodeEntries.length === 0) {
    lines.push(`  "nodes": {}${nodesSuffix}`);
  } else {
    lines.push('  "nodes": {');
    for (let i = 0; i < nodeEntries.length; i++) {
      const [k, v] = nodeEntries[i]!;
      const comma = i < nodeEntries.length - 1 ? ',' : '';
      lines.push(`    ${JSON.stringify(k)}: ${JSON.stringify(v)}${comma}`);
    }
    lines.push(`  }${nodesSuffix}`);
  }

  for (let s = 0; s < optionalSections.length; s++) {
    const sec = optionalSections[s]!;
    const suffix = s < optionalSections.length - 1 ? ',' : '';
    const isArray = sec.key === 'buses';
    lines.push(`  "${sec.key}": ${isArray ? '[' : '{'}`);
    for (let i = 0; i < sec.rows.length; i++) {
      const comma = i < sec.rows.length - 1 ? ',' : '';
      lines.push(`${sec.rows[i]!}${comma}`);
    }
    lines.push(`  ${isArray ? ']' : '}'}${suffix}`);
  }

  lines.push('}');
  return `/* ${OSTIS_LAYOUT_MARKER}\n${escapeBlockCommentPayload(lines.join('\n'))}\n*/`;
}

/* ----------------------------------------------------- runtime extraction */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parsePoint(raw: unknown): LayoutPoint | undefined {
  if (!isRecord(raw) || !isFiniteNum(raw['x']) || !isFiniteNum(raw['y'])) return undefined;
  return { x: raw['x'], y: raw['y'] };
}

function parsePointArray(raw: unknown, minLength: number): LayoutPoint[] | undefined {
  if (!Array.isArray(raw) || raw.length < minLength) return undefined;
  const pts: LayoutPoint[] = [];
  for (const item of raw) {
    const pt = parsePoint(item);
    if (pt === undefined) return undefined;
    pts.push(pt);
  }
  return pts;
}

function parseNodes(raw: unknown): Record<string, LayoutNodeEntry> | undefined {
  if (!isRecord(raw)) return undefined;
  const nodes: Record<string, LayoutNodeEntry> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!isRecord(val) || !isFiniteNum(val['x']) || !isFiniteNum(val['y'])) return undefined;
    let aliases: LayoutPoint[] | undefined;
    if (val['aliases'] !== undefined) {
      aliases = parsePointArray(val['aliases'], 0);
      if (aliases === undefined) return undefined;
    }
    nodes[key] = { x: val['x'], y: val['y'], ...(aliases !== undefined ? { aliases } : {}) };
  }
  return nodes;
}

function parseBuses(raw: unknown): LayoutBusEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const buses: LayoutBusEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item['owner'] !== 'string') return undefined;
    if (item['aliasIndex'] !== undefined && !isNonNegInt(item['aliasIndex'])) return undefined;
    const points = parsePointArray(item['points'], 2);
    if (points === undefined) return undefined;
    buses.push({
      owner: item['owner'],
      ...(item['aliasIndex'] !== undefined ? { aliasIndex: item['aliasIndex'] } : {}),
      points,
    });
  }
  return buses;
}

function parseEdges(raw: unknown): Record<string, LayoutEdgeEntry> | undefined {
  if (!isRecord(raw)) return undefined;
  const edges: Record<string, LayoutEdgeEntry> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!isRecord(val)) return undefined;
    let points: LayoutPoint[] | undefined;
    if (val['points'] !== undefined) {
      points = parsePointArray(val['points'], 0);
      if (points === undefined) return undefined;
    }
    if (val['beginDot'] !== undefined && !isFiniteNum(val['beginDot'])) return undefined;
    if (val['endDot'] !== undefined && !isFiniteNum(val['endDot'])) return undefined;
    if (val['beginAlias'] !== undefined && !isNonNegInt(val['beginAlias'])) return undefined;
    if (val['endAlias'] !== undefined && !isNonNegInt(val['endAlias'])) return undefined;
    if (val['beginBus'] !== undefined && !isNonNegInt(val['beginBus'])) return undefined;
    if (val['endBus'] !== undefined && !isNonNegInt(val['endBus'])) return undefined;
    edges[key] = {
      ...(points !== undefined ? { points } : {}),
      ...(val['beginDot'] !== undefined ? { beginDot: val['beginDot'] } : {}),
      ...(val['endDot'] !== undefined ? { endDot: val['endDot'] } : {}),
      ...(val['beginAlias'] !== undefined ? { beginAlias: val['beginAlias'] } : {}),
      ...(val['endAlias'] !== undefined ? { endAlias: val['endAlias'] } : {}),
      ...(val['beginBus'] !== undefined ? { beginBus: val['beginBus'] } : {}),
      ...(val['endBus'] !== undefined ? { endBus: val['endBus'] } : {}),
    };
  }
  return edges;
}

function parseContours(raw: unknown): Record<string, LayoutContourEntry> | undefined {
  if (!isRecord(raw)) return undefined;
  const contours: Record<string, LayoutContourEntry> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!isRecord(val)) return undefined;
    const points = parsePointArray(val['points'], 3);
    if (points === undefined) return undefined;
    contours[key] = { points };
  }
  return contours;
}

function validateLayoutPayload(raw: unknown): ScsLayoutBlockV1 | undefined {
  if (!isRecord(raw) || raw['version'] !== OSTIS_LAYOUT_VERSION) return undefined;
  if (raw['foldMainIdtf'] !== undefined && typeof raw['foldMainIdtf'] !== 'boolean') return undefined;
  const nodes = parseNodes(raw['nodes']);
  if (nodes === undefined) return undefined;

  let buses: LayoutBusEntry[] | undefined;
  if (raw['buses'] !== undefined) {
    buses = parseBuses(raw['buses']);
    if (buses === undefined) return undefined;
  }
  let edges: Record<string, LayoutEdgeEntry> | undefined;
  if (raw['edges'] !== undefined) {
    edges = parseEdges(raw['edges']);
    if (edges === undefined) return undefined;
  }
  let contours: Record<string, LayoutContourEntry> | undefined;
  if (raw['contours'] !== undefined) {
    contours = parseContours(raw['contours']);
    if (contours === undefined) return undefined;
  }

  return {
    version: OSTIS_LAYOUT_VERSION,
    ...(raw['foldMainIdtf'] !== undefined ? { foldMainIdtf: raw['foldMainIdtf'] } : {}),
    nodes,
    ...(buses !== undefined ? { buses } : {}),
    ...(edges !== undefined ? { edges } : {}),
    ...(contours !== undefined ? { contours } : {}),
  };
}

/** Collects raw inner bodies of top-level `/* ... *\/` comments while skipping SCs literals. */
function collectBlockComments(input: string): string[] {
  const comments: string[] = [];
  let pos = 0;
  while (pos < input.length) {
    const ch = input[pos]!;
    if (ch === '/' && input[pos + 1] === '/') {
      pos += 2;
      while (pos < input.length && input[pos] !== '\n' && input[pos] !== '\r') pos++;
      continue;
    }
    if (ch === '/' && input[pos + 1] === '*') {
      const end = input.indexOf('*/', pos + 2);
      if (end === -1) break;
      comments.push(input.slice(pos + 2, end));
      pos = end + 2;
      continue;
    }
    if (ch === '"') {
      pos++;
      while (pos < input.length) {
        if (input[pos] === '\\') pos += 2;
        else if (input[pos] === '"') {
          pos++;
          break;
        } else pos++;
      }
      continue;
    }
    if (input.startsWith('[*', pos)) {
      pos += 2;
      continue;
    }
    if (input.startsWith('![', pos) || ch === '[') {
      const isBang = ch === '!';
      pos += isBang ? 2 : 1;
      while (pos < input.length) {
        if (input[pos] === '\\') pos += 2;
        else if (isBang && input[pos] === ']' && input[pos + 1] === '!') {
          pos += 2;
          break;
        } else if (!isBang && input[pos] === ']') {
          pos++;
          break;
        } else pos++;
      }
      continue;
    }
    pos++;
  }
  return comments;
}

export function extractScsLayoutBlock(input: string): ScsLayoutBlockV1 | undefined {
  const comments = collectBlockComments(input);
  for (let i = comments.length - 1; i >= 0; i--) {
    const trimmed = comments[i]!.trim();
    if (!trimmed.startsWith('@ostis-studio-layout:')) continue;
    const nlIdx = trimmed.indexOf('\n');
    if (nlIdx === -1) return undefined;
    const header = trimmed.slice(0, nlIdx).trim();
    if (header !== OSTIS_LAYOUT_MARKER) return undefined;
    const jsonText = trimmed.slice(nlIdx + 1).trim();
    try {
      const parsed: unknown = JSON.parse(jsonText);
      return validateLayoutPayload(parsed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
