/** `parentId` value of objects that are not inside a contour. */
export const NO_PARENT = '0';

/** 2D Cartesian point in scene (or screen) pixel coordinates. */
export interface Point {
  x: number;
  y: number;
}

/** Discriminator for the four structural SCg element kinds. */
export type ElementKind = 'node' | 'pair' | 'bus' | 'contour';

/**
 * Label font and metrics stored by serialization adapters. Every field is optional: missing
 * fields mean "renderer's default".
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
   * Opaque serialization-format attributes the core model does not interpret, kept verbatim
   * so lossless format round-trips never drop adapter metadata.
   */
  extra?: Record<string, string>;
  /** Optional `sc-memory` address assigned by `src/ostis/` during live server sync (Phase 2). */
  scAddr?: number;
}

/** Storage kind of a node's `sc-link` payload (`empty` means plain sc-node without content). */
export type ScgContentKind = 'empty' | 'string' | 'int' | 'real' | 'data' | 'url';

/** Payload attached to a node (`sc-link` content or URL). */
export interface ScgContent {
  kind: ScgContentKind;
  mimeType: string;
  fileName: string;
  visible: boolean;
  /** Text payload (string/int/real/url) or base64 payload (data); empty for `empty`. */
  data: string;
}

/** Vertex element representing an OSTIS 0.10 sc-node or sc-link (when `content.kind !== 'empty'`). */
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

/**
 * Suffix for adapter-owned legacy type hints stored in `ScgObjectBase.extra`
 * (e.g. `<format>:legacyType` for pre-0.10 arc dialects without an exact 0.10 bitmask).
 */
export const LEGACY_TYPE_HINT_SUFFIX = ':legacyType';

/** True when an element carries an adapter-owned legacy type hint in `extra`. */
export function hasLegacyTypeHint(el: Pick<ScgObjectBase, 'extra'>): boolean {
  if (el.extra === undefined) return false;
  for (const key of Object.keys(el.extra)) {
    if (key.endsWith(LEGACY_TYPE_HINT_SUFFIX)) return true;
  }
  return false;
}

/**
 * Removes all adapter-owned legacy type hints (`*:legacyType`) from `el.extra`,
 * returning the removed key/value pairs so commands can restore them cleanly on undo.
 */
export function clearLegacyFormatHints(el: Pick<ScgObjectBase, 'extra'>): Record<string, string> | undefined {
  if (el.extra === undefined) return undefined;
  let removed: Record<string, string> | undefined;
  for (const key of Object.keys(el.extra)) {
    if (!key.endsWith(LEGACY_TYPE_HINT_SUFFIX)) continue;
    removed ??= {};
    removed[key] = el.extra[key]!;
    delete el.extra[key];
  }
  if (removed !== undefined && Object.keys(el.extra).length === 0) {
    delete el.extra;
  }
  return removed;
}

/** Restores previously cleared legacy format hints onto `el.extra` (used by undo). */
export function restoreLegacyFormatHints(
  el: Pick<ScgObjectBase, 'extra'>,
  hints: Readonly<Record<string, string>> | undefined,
): void {
  clearLegacyFormatHints(el);
  if (hints === undefined) return;
  const entries = Object.entries(hints);
  if (entries.length === 0) return;
  el.extra ??= {};
  for (const [key, value] of entries) {
    el.extra[key] = value;
  }
}

/**
 * Returns the effective visual OSTIS 0.10 ScType mask for an element:
 * uses prefix-inferred `inferredScType` when present on a node, otherwise its canonical `scType`.
 */
export function getEffectiveScType(el: Pick<ScgNode, 'scType' | 'inferredScType'> | Pick<ScgPair, 'scType'>): number {
  return 'inferredScType' in el && el.inferredScType !== undefined ? el.inferredScType : el.scType;
}

/** Returns the optional prefix-inferred visual ScType hint on a node, if present. */
export function getInferredScType(node: Pick<ScgNode, 'inferredScType'>): number | undefined {
  return node.inferredScType;
}

/** True when a node carries a prefix-inferred visual ScType hint distinct from its canonical `scType`. */
export function hasInferredScType(node: Pick<ScgNode, 'inferredScType'>): boolean {
  return node.inferredScType !== undefined;
}

/** Sets or clears the optional prefix-inferred visual ScType hint on a node. */
export function setInferredScType(node: Pick<ScgNode, 'inferredScType'>, scType: number | undefined): void {
  if (scType !== undefined) {
    node.inferredScType = scType;
  } else {
    delete node.inferredScType;
  }
}

/** Clears `inferredScType` from a node and returns the previous value (if any) for undo snapshots. */
export function clearInferredScType(node: Pick<ScgNode, 'inferredScType'>): number | undefined {
  const prev = node.inferredScType;
  delete node.inferredScType;
  return prev;
}

/** Returns a spreadable property fragment copying `inferredScType` only when defined. */
export function copyInferredScType(source: Pick<ScgNode, 'inferredScType'>): { inferredScType?: number } {
  return source.inferredScType !== undefined ? { inferredScType: source.inferredScType } : {};
}

/** Binary connector element (edge, common arc, or membership arc) linking two SCg elements. */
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

/** Purely graphical bus trunk extending a node so multiple arcs can attach along its polyline. */
export interface ScgBus extends ScgObjectBase {
  kind: 'bus';
  /** Id of the node the bus belongs to. */
  ownerId: string;
  /** Full polyline in scene coordinates; the first point lies on the owner node. */
  points: Point[];
}

/** Closed polygonal contour grouping elements into a semantic `sc_node_structure`. */
export interface ScgContour extends ScgObjectBase {
  kind: 'contour';
  /** Closed polygon in scene coordinates (the last point is not a repeat of the first). */
  points: Point[];
}

/** Discriminated union of all SCg element records stored in `ScgDocument.elements`. */
export type ScgElement = ScgNode | ScgPair | ScgBus | ScgContour;

/** Type-level map from `ElementKind` literal to its corresponding `ScgElement` interface. */
export interface ScgElementByKind {
  node: ScgNode;
  pair: ScgPair;
  bus: ScgBus;
  contour: ScgContour;
}

/** Source-format dialect and encoding metadata attached by legacy XML document importers. */
export interface GwfDocumentMeta {
  /** Dialect version tag (`'1.6'` or `'2.0'`). */
  version: '1.6' | '2.0';
  /** Source byte-encoding tag preserved as the default save charset. */
  encoding: 'utf-8' | 'windows-1251';
}

/**
 * An SCg fragment. All coordinates of all elements are scene coordinates: containment in a
 * contour is expressed only through `parentId`, never through coordinate nesting.
 */
export interface ScgDocument {
  /** Present only when imported from legacy 1.6/2.0 XML documents to preserve dialect & encoding defaults. */
  gwf?: GwfDocumentMeta;
  /** All elements by id, in file order. */
  elements: Map<string, ScgElement>;
}

/**
 * True when `idtf` can be a system identifier in SCs 0.10: the `ID_SYSTEM` alphabet is
 * `[a-zA-Z0-9_.]` only, and at least one ASCII alphanumeric character is required (matching
 * live `sc-machine@0.10.2`, excluding `...`, `_...`, dot-only, and underscore-only spellings).
 */
export function isValidSystemIdtf(idtf: string): boolean {
  return idtf.length > 0 && /^[a-zA-Z0-9_.]+$/.test(idtf) && /[a-zA-Z0-9]/.test(idtf);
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

/** Options controlling label visibility in `buildDisplayLabelResolver`. */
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

    let aliasSystemIdtf = '';
    if (el.kind === 'node' && el.visualAliasOfId !== undefined) {
      const seen = new Set<string>([el.id]);
      let cur: ScgElement | undefined = doc.elements.get(el.visualAliasOfId);
      while (cur?.kind === 'node' && !seen.has(cur.id)) {
        seen.add(cur.id);
        const canonOwn = getOwnMainIdtf(cur, preferredLang);
        if (canonOwn !== undefined) return canonOwn;
        if (aliasSystemIdtf.length === 0 && cur.systemIdtf.length > 0) {
          aliasSystemIdtf = cur.systemIdtf;
        }
        cur = cur.visualAliasOfId !== undefined ? doc.elements.get(cur.visualAliasOfId) : undefined;
      }
    }

    const effectiveSystemIdtf = el.systemIdtf.length > 0 ? el.systemIdtf : aliasSystemIdtf;
    if (effectiveSystemIdtf.length > 0) {
      const inherited = bySystemIdtf.get(effectiveSystemIdtf);
      if (inherited !== undefined) return inherited;
      if (options.hideSyntheticSets && isSyntheticSetIdtf(effectiveSystemIdtf)) return '';
      return effectiveSystemIdtf;
    }
    return '';
  };
}

/**
 * Returns IDs of isolated root-level nodes (`parentId === '0'`, no incident pairs/buses or
 * referencing visual aliases, non-link, non-empty `systemIdtf`) whose `systemIdtf` already appears
 * inside at least one contour.
 */
export function findRedundantDictionaryNodeIds(doc: ScgDocument): Set<string> {
  const contourSystemIdtfs = new Set<string>();
  const referencedIds = new Set<string>();

  for (const el of doc.elements.values()) {
    if (el.parentId !== NO_PARENT && el.systemIdtf.length > 0) {
      contourSystemIdtfs.add(el.systemIdtf);
    }
    if (el.kind === 'pair') {
      referencedIds.add(el.beginId);
      referencedIds.add(el.endId);
    } else if (el.kind === 'bus') {
      referencedIds.add(el.ownerId);
    } else if (el.kind === 'node' && el.visualAliasOfId !== undefined) {
      referencedIds.add(el.visualAliasOfId);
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
 * Splits a legacy single-string identifier (imported `idtf` or quick-edit input) into
 * OSTIS 0.10 `systemIdtf` vs `mainIdtfs` (`lang_ru` for Cyrillic, `lang_en` otherwise).
 */
export function classifyLegacyIdtf(raw: string): { systemIdtf: string; mainIdtfs: Record<string, string> } {
  if (raw === '') return { systemIdtf: '', mainIdtfs: {} };
  if (isValidSystemIdtf(raw)) return { systemIdtf: raw, mainIdtfs: {} };
  if (/[\u0400-\u04FF]/.test(raw)) return { systemIdtf: '', mainIdtfs: { lang_ru: raw } };
  return { systemIdtf: '', mainIdtfs: { lang_en: raw } };
}
