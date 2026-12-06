export interface Point {
  x: number;
  y: number;
}

export type ElementKind = 'node' | 'pair' | 'bus' | 'contour';

/** Byte encodings OSTIS Studio can read and write. GWF files use both. */
export type ByteEncodingName = 'utf-8' | 'windows-1251';

/**
 * Label font and metrics exactly as GWF stores them. Every field is optional: files written
 * by different KBE versions carry different subsets, and a missing field means "renderer's
 * default".
 */
export interface ScgText {
  /** Left edge of the identifier's bounding box, in the owner's local coordinates. */
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  /** RGB colour of the label, 0xRRGGBB. */
  color?: number;
  angle?: number;
  font?: string;
  fontSize?: number;
}

interface ScgObjectBase {
  /** Unique within a document. "0" is reserved and means "no object". */
  id: string;
  /** OSTIS 0.10 system identifier (`ID_SYSTEM`: `[a-zA-Z0-9_.]*`), empty string if anonymous. */
  systemIdtf: string;
  /** Multilingual `nrel_main_idtf` labels keyed by language system id (e.g. `lang_ru`, `lang_en`). */
  mainIdtfs: Record<string, string>;
  /** Id of the contour that contains the object, or "0" at the top level. */
  parentId: string;
  /** RGB colour of the shape, 0xRRGGBB. */
  shapeColor: number;
  text: ScgText;
  /**
   * GWF attributes the model does not interpret, kept verbatim (keys of `<content>`
   * attributes are prefixed with `content/`) so that saving never drops them.
   */
  extra?: Record<string, string>;
  /** Optional `sc-memory` address assigned by `src/ostis/` during live server sync (Phase 2). */
  scAddr?: number;
}

export type ScgContentKind = 'empty' | 'string' | 'int' | 'real' | 'data' | 'url';

/** Payload attached to a node (GWF `<content>` or SCs `[...]` / `"..."`). */
export interface ScgContent {
  kind: ScgContentKind;
  mimeType: string;
  fileName: string;
  visible: boolean;
  /** Text payload (string/int/real/url) or base64 payload (data); empty for `empty`. */
  data: string;
}

export interface ScgNode extends ScgObjectBase {
  kind: 'node';
  /** Canonical 16-bit OSTIS 0.10 ScType mask. */
  scType: number;
  /** Optional prefix-inferred 0.10 type hint (never mutates true `scType`). */
  inferredScType?: number;
  /** Canonical node id when this node is a visual layout clone (e.g. `lang_ru` or `rrel_1`). */
  visualAliasOfId?: string;
  /** Position in scene coordinates. */
  pos: Point;
  content: ScgContent;
}

/** Key in `ScgPair.extra` preserving legacy GWF temporal-fuzzy arc dialect for GWF round-trips. */
export const GWF_LEGACY_TYPE_KEY = 'gwf:legacyType';

export function isLegacyTemporalFuzzyPair(pair: Pick<ScgPair, 'extra'>): boolean {
  return pair.extra?.[GWF_LEGACY_TYPE_KEY] !== undefined;
}

export interface ScgPair extends ScgObjectBase {
  kind: 'pair';
  /** Canonical 16-bit OSTIS 0.10 ScType mask. */
  scType: number;
  beginId: string;
  endId: string;
  /** Relative position [0..1] of the arrow start along the begin object's outline. */
  beginDot: number;
  endDot: number;
  /** Intermediate polyline points in scene coordinates, without the two end points. */
  points: Point[];
}

export interface ScgBus extends ScgObjectBase {
  kind: 'bus';
  /** Id of the node the bus belongs to. */
  ownerId: string;
  /** Full polyline in scene coordinates; the first point lies on the owner node. */
  points: Point[];
}

export interface ScgContour extends ScgObjectBase {
  kind: 'contour';
  /** Closed polygon in scene coordinates (the last point is not a repeat of the first). */
  points: Point[];
}

export type ScgElement = ScgNode | ScgPair | ScgBus | ScgContour;

export interface ScgElementByKind {
  node: ScgNode;
  pair: ScgPair;
  bus: ScgBus;
  contour: ScgContour;
}

export interface GwfDocumentMeta {
  /** GWF dialect label. "2.0" is written by current KBE builds, "1.6" by older ones. */
  version: GwfVersion;
  /** Encoding the document was read from; the default when it is saved back. */
  encoding: ByteEncodingName;
}

/**
 * An SCg fragment. All coordinates of all elements are scene coordinates: containment in a
 * contour is expressed only through `parentId`, never through coordinate nesting.
 */
export interface ScgDocument {
  /** Present only when imported from legacy GWF 1.6/2.0 to preserve dialect & encoding defaults. */
  gwf?: GwfDocumentMeta;
  /** All elements by id, in file order. */
  elements: Map<string, ScgElement>;
}

export type GwfVersion = '1.6' | '2.0';

/**
 * True when `idtf` can be a system identifier in SCs 0.10: the `ID_SYSTEM` alphabet is
 * `[a-zA-Z0-9_.]` only, and the reserved spellings (`...`, `_...`, dot-only, underscore
 * without a name) are excluded.
 */
export function isValidSystemIdtf(idtf: string): boolean {
  return (
    idtf.length > 0 &&
    /^[a-zA-Z0-9_.]+$/.test(idtf) &&
    idtf !== '...' &&
    idtf !== '_...' &&
    !/^\.+$/.test(idtf) &&
    !/^\.*_$/.test(idtf)
  );
}

/**
 * Whether a system identifier denotes a `const` element — exactly
 * `TypeResolver::IsConst` from sc-machine: skip the leading dots, then the identifier is
 * `var` iff the first remaining character is `_`.
 */
export function isSystemIdtfConst(idtf: string): boolean {
  let i = 0;
  while (i < idtf.length - 1 && idtf[i] === '.') i++;
  return idtf[i] !== '_';
}

function getOwnMainIdtf(el: Pick<ScgObjectBase, 'mainIdtfs'>, preferredLang = 'lang_ru'): string | undefined {
  const preferred = Object.hasOwn(el.mainIdtfs, preferredLang) ? el.mainIdtfs[preferredLang] : undefined;
  if (preferred !== undefined && preferred.length > 0) return preferred;

  for (const fallbackLang of ['lang_ru', 'lang_en']) {
    if (fallbackLang === preferredLang) continue;
    const candidate = Object.hasOwn(el.mainIdtfs, fallbackLang) ? el.mainIdtfs[fallbackLang] : undefined;
    if (candidate !== undefined && candidate.length > 0) return candidate;
  }

  const otherLangs = Object.keys(el.mainIdtfs)
    .filter((k) => k !== preferredLang && k !== 'lang_ru' && k !== 'lang_en')
    .sort((a, b) => a.localeCompare(b));
  for (const lang of otherLangs) {
    const candidate = el.mainIdtfs[lang];
    if (candidate !== undefined && candidate.length > 0) return candidate;
  }

  return undefined;
}

/**
 * Human-readable display label for an SCg element: prefers `mainIdtfs[preferredLang]`,
 * then `lang_ru`, `lang_en`, other language keys sorted alphabetically, and finally `systemIdtf`.
 */
export function getDisplayIdtf(el: Pick<ScgObjectBase, 'systemIdtf' | 'mainIdtfs'>, preferredLang = 'lang_ru'): string {
  return getOwnMainIdtf(el, preferredLang) ?? el.systemIdtf;
}

/** True when `idtf` is an auto-generated anonymous set name (`..set_12`, `.._set_4`). */
export function isSyntheticSetIdtf(idtf: string): boolean {
  return /^\.\._?set_\d+$/.test(idtf);
}

export interface DisplayLabelOptions {
  readonly hideSyntheticSets?: boolean;
}

/**
 * Builds a document-aware read-only display label resolver: uses the element's own `mainIdtfs`,
 * falls back through `visualAliasOfId` to its canonical node, then inherits `mainIdtfs` declared
 * on another element with the same `systemIdtf` (e.g. top-level declarations for contour symbols),
 * without mutating `element.mainIdtfs` or altering SCs export.
 */
export function buildDisplayLabelResolver(
  doc: ScgDocument,
  preferredLang = 'lang_ru',
  options: DisplayLabelOptions = {},
): (el: ScgElement) => string {
  const bySystemIdtf = new Map<string, string>();
  // Prefer top-level declarations (`parentId === '0'`) first, then any contour declaration.
  for (const passTopOnly of [true, false] as const) {
    for (const el of doc.elements.values()) {
      if (passTopOnly && el.parentId !== '0') continue;
      if (el.systemIdtf.length === 0 || bySystemIdtf.has(el.systemIdtf)) continue;
      const own = getOwnMainIdtf(el, preferredLang);
      if (own !== undefined) bySystemIdtf.set(el.systemIdtf, own);
    }
  }

  return (el: ScgElement): string => {
    const own = getOwnMainIdtf(el, preferredLang);
    if (own !== undefined) return own;

    if (el.kind === 'node' && el.visualAliasOfId !== undefined) {
      const seen = new Set<string>([el.id]);
      let cur: ScgElement | undefined = doc.elements.get(el.visualAliasOfId);
      while (cur?.kind === 'node' && !seen.has(cur.id)) {
        seen.add(cur.id);
        const canonOwn = getOwnMainIdtf(cur, preferredLang);
        if (canonOwn !== undefined) return canonOwn;
        cur = cur.visualAliasOfId !== undefined ? doc.elements.get(cur.visualAliasOfId) : undefined;
      }
    }

    if (el.systemIdtf.length > 0) {
      const inherited = bySystemIdtf.get(el.systemIdtf);
      if (inherited !== undefined) return inherited;
      if (options.hideSyntheticSets && isSyntheticSetIdtf(el.systemIdtf)) return '';
      return el.systemIdtf;
    }
    return '';
  };
}

/**
 * Returns IDs of isolated root-level nodes (`parentId === '0'`, no incident pairs/buses,
 * non-link, non-empty `systemIdtf`) whose `systemIdtf` already appears inside at least one contour.
 */
export function findRedundantDictionaryNodeIds(doc: ScgDocument): Set<string> {
  const contourSystemIdtfs = new Set<string>();
  const referencedIds = new Set<string>();

  for (const el of doc.elements.values()) {
    if (el.parentId !== '0' && el.systemIdtf.length > 0) {
      contourSystemIdtfs.add(el.systemIdtf);
    }
    if (el.kind === 'pair') {
      referencedIds.add(el.beginId);
      referencedIds.add(el.endId);
    } else if (el.kind === 'bus') {
      referencedIds.add(el.ownerId);
    }
  }

  const redundant = new Set<string>();
  for (const el of doc.elements.values()) {
    if (
      el.kind === 'node' &&
      el.parentId === '0' &&
      el.content.kind === 'empty' &&
      el.systemIdtf.length > 0 &&
      !referencedIds.has(el.id) &&
      contourSystemIdtfs.has(el.systemIdtf)
    ) {
      redundant.add(el.id);
    }
  }
  return redundant;
}

/**
 * Splits a legacy single-string identifier (GWF `idtf` or quick-edit input) into
 * OSTIS 0.10 `systemIdtf` vs `mainIdtfs` (`lang_ru` for Cyrillic, `lang_en` otherwise).
 */
export function classifyLegacyIdtf(raw: string): { systemIdtf: string; mainIdtfs: Record<string, string> } {
  if (raw === '') return { systemIdtf: '', mainIdtfs: {} };
  if (isValidSystemIdtf(raw)) return { systemIdtf: raw, mainIdtfs: {} };
  if (/[\u0400-\u04FF]/.test(raw)) return { systemIdtf: '', mainIdtfs: { lang_ru: raw } };
  return { systemIdtf: '', mainIdtfs: { lang_en: raw } };
}
