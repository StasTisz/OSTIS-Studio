import type { ScgContentKind, ScgPair } from '../../core/model.ts';

/** GWF dialect labels KBE accepts (checked in GwfObjectInfoReader::read). */
export const GWF_VERSIONS = ['1.6', '2.0'] as const;

/** Supported legacy GWF dialect versions. */
export type GwfVersion = (typeof GWF_VERSIONS)[number];

/** `type` attribute of `<content>` — SCgContent::ContType in KBE. */
export const CONTENT_KIND_BY_GWF: Record<string, ScgContentKind> = {
  '0': 'empty',
  '1': 'string',
  '2': 'int',
  '3': 'real',
  '4': 'data',
};

/** Reverse lookup mapping `ScgContentKind` back to GWF `<content type="...">` numeric codes. */
export const CONTENT_GWF_BY_KIND: Record<ScgContentKind, string> = {
  empty: '0',
  string: '1',
  int: '2',
  real: '3',
  data: '4',
  url: '1',
};

const OBJECT_ATTRS = [
  'type',
  'idtf',
  'shapeColor',
  'id',
  'parent',
  'left',
  'top',
  'right',
  'bottom',
  'textColor',
  'text_angle',
  'text_font',
  'font_size',
];

/**
 * Attributes of each element that the model interprets — or reads and deliberately drops
 * (`haveBus` and `b_x…e_y` are derived again on save, exactly as KBE does). Anything else
 * goes to `ScgObject.extra`.
 */
export const NODE_ATTRS: ReadonlySet<string> = new Set([
  ...OBJECT_ATTRS,
  'x',
  'y',
  'haveBus',
  'idtf_pos',
  'show_content',
]);
/** Interpreted XML attributes on `<pair>` / `<arc>` tags (all others go to `extra`). */
export const PAIR_ATTRS: ReadonlySet<string> = new Set([
  ...OBJECT_ATTRS,
  'id_b',
  'id_e',
  'b_x',
  'b_y',
  'e_x',
  'e_y',
  'dotBBalance',
  'dotEBalance',
]);
/** Interpreted XML attributes on `<bus>` tags. */
export const BUS_ATTRS: ReadonlySet<string> = new Set([...OBJECT_ATTRS, 'owner', 'b_x', 'b_y', 'e_x', 'e_y']);
/** Interpreted XML attributes on `<contour>` tags. */
export const CONTOUR_ATTRS: ReadonlySet<string> = new Set(OBJECT_ATTRS);
/** Interpreted XML attributes on `<content>` tags. */
export const CONTENT_ATTRS: ReadonlySet<string> = new Set(['type', 'mime_type', 'content_visibility', 'file_name']);

/** Key prefix under which unknown `<content>` attributes are kept in `ScgObject.extra`. */
export const CONTENT_EXTRA_PREFIX = 'content/';

/** Key prefix for non-core GWF metadata preserved in `extra` for lossless GWF round-trips. */
export const GWF_EXTRA_PREFIX = 'gwf:';

/** Key in `ScgNode.extra` storing non-zero KBE `idtf_pos` enum values. */
export const GWF_IDTF_POS_KEY = 'gwf:idtf_pos';

/** Key in `ScgPair.extra` preserving legacy GWF temporal-fuzzy arc dialect for lossless GWF round-trips. */
export const GWF_LEGACY_TYPE_KEY = 'gwf:legacyType';

/** Allowed values for `GWF_LEGACY_TYPE_KEY` representing legacy GWF temporal-fuzzy arcs. */
export const LEGACY_TEMPORAL_FUZZY_TYPES: ReadonlySet<string> = new Set([
  'arc/const/fuz/temp',
  'arc/var/fuz/temp',
  'arc/meta/fuz/temp',
  'pair/const/fuz/temp/orient/accessory',
  'pair/var/fuz/temp/orient/accessory',
  'pair/const/fuz/temp/orient/membership',
  'pair/var/fuz/temp/orient/membership',
]);

/** True when a pair preserves a known legacy GWF temporal-fuzzy arc type hint. */
export function isLegacyTemporalFuzzyPair(pair: Pick<ScgPair, 'extra'>): boolean {
  const value = pair.extra?.[GWF_LEGACY_TYPE_KEY];
  return value !== undefined && LEGACY_TEMPORAL_FUZZY_TYPES.has(value);
}
