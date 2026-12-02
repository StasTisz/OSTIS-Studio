/*
 * SCg type system.
 *
 * The vocabulary is the set of "type aliases" KBE keeps in memory (see createTypesMap()
 * in references/kbe-legacy/sources/plugins/scg/gwf/gwfobjectinforeader.cpp and
 * gwfstreamwriter.cpp). GWF files store a shorter legacy spelling; the tables below are
 * the exact maps KBE applies, so a file read by KBE and by KBE 2.0 yields identical types —
 * including KBE's own normalisation: `node/meta/*` nodes become `var`, `atom` becomes
 * `group`, `symmetry` becomes `tuple`.
 */

export type Constness = 'const' | 'var';
export type NodeStruct = 'general' | 'abstract' | 'material' | 'struct' | 'tuple' | 'role' | 'relation' | 'group';
export type PairSign = 'pos' | 'neg' | 'fuz';
export type PairTemporal = 'perm' | 'temp';
export type PairOrientation = 'orient' | 'noorient';

export type NodeTypeAlias = 'node/-/not_define' | `node/${Constness}/${NodeStruct}`;

/**
 * Pair type alias. Every pair is either an *arc* (curved, its ends attach anywhere on a
 * shape — the alias ends with `/accessory`) or an *edge* (straight, drawn between two
 * objects — `pair/<constness>/-/-/<orientation>`). Components that a form does not use are `-`.
 */
export type PairTypeAlias =
  | `pair/${Constness}/${PairSign}/${PairTemporal}/orient/accessory`
  | `pair/${Constness}/-/-/${PairOrientation}`
  | 'pair/-/-/-/orient/accessory'
  | 'pair/-/-/-/orient'
  | 'pair/-/-/-/noorient';

export type ScgTypeAlias = NodeTypeAlias | PairTypeAlias;

/* ------------------------------------------------------------------ nodes */

/** GWF spelling of a node type as KBE understands it on input (legacy synonyms included). */
const NODE_GWF_TO_ALIAS: Record<string, NodeTypeAlias> = {
  'node/-/not_define': 'node/-/not_define',
  'node/const/not_define': 'node/-/not_define',
  'node/const/general_node': 'node/const/general',
  'node/const/predmet': 'node/const/abstract',
  'node/const/material': 'node/const/material',
  'node/const/nopredmet': 'node/const/struct',
  'node/const/symmetry': 'node/const/tuple',
  'node/const/asymmetry': 'node/const/tuple',
  'node/const/attribute': 'node/const/role',
  'node/const/relation': 'node/const/relation',
  'node/const/atom': 'node/const/group',
  'node/const/group': 'node/const/group',
  'node/var/not_define': 'node/var/general',
  'node/var/general_node': 'node/var/general',
  'node/var/predmet': 'node/var/abstract',
  'node/var/material': 'node/var/material',
  'node/var/nopredmet': 'node/var/struct',
  'node/var/symmetry': 'node/var/tuple',
  'node/var/asymmetry': 'node/var/tuple',
  'node/var/attribute': 'node/var/role',
  'node/var/relation': 'node/var/relation',
  'node/var/atom': 'node/var/group',
  'node/var/group': 'node/var/group',
  'node/meta/not_define': 'node/-/not_define',
  'node/meta/general_node': 'node/var/general',
  'node/meta/predmet': 'node/var/abstract',
  'node/meta/nopredmet': 'node/var/struct',
  'node/meta/symmetry': 'node/var/tuple',
  'node/meta/asymmetry': 'node/var/tuple',
  'node/meta/attribute': 'node/var/role',
  'node/meta/relation': 'node/var/relation',
  'node/meta/atom': 'node/var/group',
  'node/meta/group': 'node/var/group',
};

/** GWF spelling KBE writes out — one canonical string per alias. */
const NODE_ALIAS_TO_GWF: Record<NodeTypeAlias, string> = {
  'node/-/not_define': 'node/-/not_define',
  'node/const/general': 'node/const/general_node',
  'node/const/abstract': 'node/const/predmet',
  'node/const/material': 'node/const/material',
  'node/const/struct': 'node/const/nopredmet',
  'node/const/tuple': 'node/const/asymmetry',
  'node/const/role': 'node/const/attribute',
  'node/const/relation': 'node/const/relation',
  'node/const/group': 'node/const/group',
  'node/var/general': 'node/var/general_node',
  'node/var/abstract': 'node/var/predmet',
  'node/var/material': 'node/var/material',
  'node/var/struct': 'node/var/nopredmet',
  'node/var/tuple': 'node/var/asymmetry',
  'node/var/role': 'node/var/attribute',
  'node/var/relation': 'node/var/relation',
  'node/var/group': 'node/var/group',
};

/* ------------------------------------------------------------------ pairs */

/** GWF spelling of a pair type as KBE understands it on input (legacy synonyms included). */
const PAIR_GWF_TO_ALIAS: Record<string, PairTypeAlias> = {
  'arc/-/-': 'pair/-/-/-/orient/accessory',
  'pair/noorient': 'pair/-/-/-/noorient',
  'pair/orient': 'pair/-/-/-/orient',
  'arc/const/pos': 'pair/const/pos/perm/orient/accessory',
  'arc/var/pos': 'pair/var/pos/perm/orient/accessory',
  'arc/meta/pos': 'pair/var/pos/perm/orient/accessory',
  'arc/const/neg': 'pair/const/neg/perm/orient/accessory',
  'arc/var/neg': 'pair/var/neg/perm/orient/accessory',
  'arc/meta/neg': 'pair/var/neg/perm/orient/accessory',
  'arc/const/fuz': 'pair/const/fuz/perm/orient/accessory',
  'arc/var/fuz': 'pair/var/fuz/perm/orient/accessory',
  'arc/meta/fuz': 'pair/var/fuz/perm/orient/accessory',
  'arc/const/pos/temp': 'pair/const/pos/temp/orient/accessory',
  'arc/var/pos/temp': 'pair/var/pos/temp/orient/accessory',
  'arc/meta/pos/temp': 'pair/var/pos/temp/orient/accessory',
  'arc/const/neg/temp': 'pair/const/neg/temp/orient/accessory',
  'arc/var/neg/temp': 'pair/var/neg/temp/orient/accessory',
  'arc/meta/neg/temp': 'pair/var/neg/temp/orient/accessory',
  'arc/const/fuz/temp': 'pair/const/fuz/temp/orient/accessory',
  'arc/var/fuz/temp': 'pair/var/fuz/temp/orient/accessory',
  'arc/meta/fuz/temp': 'pair/var/fuz/temp/orient/accessory',
  'pair/const/synonym': 'pair/const/-/-/noorient',
  'pair/var/noorient': 'pair/var/-/-/noorient',
  'pair/meta/noorient': 'pair/var/-/-/noorient',
  'pair/const/orient': 'pair/const/-/-/orient',
  'pair/var/orient': 'pair/var/-/-/orient',
  'pair/meta/orient': 'pair/var/-/-/orient',
  // deprecated spellings kept for files written by old tools
  'pair/rail/noorient': 'pair/var/-/-/noorient',
  'pair/rail/orient': 'pair/var/-/-/orient',
  'pair/rail2/noorient': 'pair/var/-/-/noorient',
  'pair/rail2/orient': 'pair/var/-/-/orient',
};

/** GWF spelling KBE writes out — one canonical string per alias. */
const PAIR_ALIAS_TO_GWF: Record<PairTypeAlias, string> = {
  'pair/-/-/-/orient/accessory': 'arc/-/-',
  'pair/-/-/-/noorient': 'pair/noorient',
  'pair/-/-/-/orient': 'pair/orient',
  'pair/const/pos/perm/orient/accessory': 'arc/const/pos',
  'pair/var/pos/perm/orient/accessory': 'arc/var/pos',
  'pair/const/neg/perm/orient/accessory': 'arc/const/neg',
  'pair/var/neg/perm/orient/accessory': 'arc/var/neg',
  'pair/const/fuz/perm/orient/accessory': 'arc/const/fuz',
  'pair/var/fuz/perm/orient/accessory': 'arc/var/fuz',
  'pair/const/pos/temp/orient/accessory': 'arc/const/pos/temp',
  'pair/var/pos/temp/orient/accessory': 'arc/var/pos/temp',
  'pair/const/neg/temp/orient/accessory': 'arc/const/neg/temp',
  'pair/var/neg/temp/orient/accessory': 'arc/var/neg/temp',
  'pair/const/fuz/temp/orient/accessory': 'arc/const/fuz/temp',
  'pair/var/fuz/temp/orient/accessory': 'arc/var/fuz/temp',
  'pair/const/-/-/noorient': 'pair/const/synonym',
  'pair/var/-/-/noorient': 'pair/var/noorient',
  'pair/const/-/-/orient': 'pair/const/orient',
  'pair/var/-/-/orient': 'pair/var/orient',
};

const NODE_STRUCT_SYNONYMS: Readonly<Record<string, NodeStruct>> = {
  general: 'general',
  general_node: 'general',
  abstract: 'abstract',
  predmet: 'abstract',
  super_group: 'abstract',
  superclass: 'abstract',
  material: 'material',
  struct: 'struct',
  nopredmet: 'struct',
  structure: 'struct',
  tuple: 'tuple',
  symmetry: 'tuple',
  asymmetry: 'tuple',
  role: 'role',
  attribute: 'role',
  relation: 'relation',
  group: 'group',
  atom: 'group',
  class: 'group',
};

export function nodeAliasFromGwf(gwfType: string): NodeTypeAlias | undefined {
  if (Object.hasOwn(NODE_GWF_TO_ALIAS, gwfType)) return NODE_GWF_TO_ALIAS[gwfType];
  if (Object.hasOwn(NODE_ALIAS_TO_GWF, gwfType)) return gwfType as NodeTypeAlias;

  // Modern KBE (GWF 2.0) encodes a 4-part type with temporal segment: `node/<const>/<perm|temp>/<struct>`
  const parts = gwfType.split('/');
  if (parts.length !== 4 || parts[0] !== 'node') return undefined;
  const rawConst = parts[1];
  const rawTemporal = parts[2];
  const rawStruct = parts[3];
  if (rawConst === undefined || rawStruct === undefined) return undefined;
  if (rawTemporal !== 'perm' && rawTemporal !== 'temp' && rawTemporal !== '-') return undefined;

  if (rawStruct === 'not_define') {
    return rawConst === 'var' ? 'node/var/general' : 'node/-/not_define';
  }
  const struct = NODE_STRUCT_SYNONYMS[rawStruct];
  if (struct === undefined) return undefined;
  const constness: Constness | undefined =
    rawConst === 'const' ? 'const' : rawConst === 'var' || rawConst === 'meta' ? 'var' : undefined;
  if (constness === undefined) return undefined;

  const candidate = `node/${constness}/${struct}` as NodeTypeAlias;
  return Object.hasOwn(NODE_ALIAS_TO_GWF, candidate) ? candidate : undefined;
}

export function nodeAliasToGwf(alias: NodeTypeAlias): string {
  return NODE_ALIAS_TO_GWF[alias];
}

export function pairAliasFromGwf(gwfType: string): PairTypeAlias | undefined {
  if (Object.hasOwn(PAIR_GWF_TO_ALIAS, gwfType)) return PAIR_GWF_TO_ALIAS[gwfType];

  // Modern KBE (GWF 2.0) uses `/membership` instead of `/accessory` and includes `perm` on edges.
  const normalized = gwfType.endsWith('/membership') ? `${gwfType.slice(0, -'/membership'.length)}/accessory` : gwfType;

  if (Object.hasOwn(PAIR_ALIAS_TO_GWF, normalized)) return normalized as PairTypeAlias;

  const parts = normalized.split('/');
  if (parts[0] !== 'pair') return undefined;

  const rawConst = parts[1];
  const constness =
    rawConst === 'const'
      ? 'const'
      : rawConst === 'var' || rawConst === 'meta'
        ? 'var'
        : rawConst === '-'
          ? '-'
          : undefined;
  if (constness === undefined) return undefined;

  if (parts.length === 5 && parts[2] === '-' && (parts[4] === 'orient' || parts[4] === 'noorient')) {
    const candidate = `pair/${constness}/-/-/${parts[4]}` as PairTypeAlias;
    return Object.hasOwn(PAIR_ALIAS_TO_GWF, candidate) ? candidate : undefined;
  }

  if (parts.length === 6 && parts[4] === 'orient' && parts[5] === 'accessory') {
    if (constness === '-') return 'pair/-/-/-/orient/accessory';
    const candidate = `pair/${constness}/${parts[2]}/${parts[3]}/orient/accessory` as PairTypeAlias;
    return Object.hasOwn(PAIR_ALIAS_TO_GWF, candidate) ? candidate : undefined;
  }

  return undefined;
}

export function pairAliasToGwf(alias: PairTypeAlias): string {
  return PAIR_ALIAS_TO_GWF[alias];
}

/** True for arcs (curved pairs), false for edges. */
export function isArcAlias(alias: PairTypeAlias): boolean {
  return alias.endsWith('/accessory');
}

export function allNodeTypeAliases(): NodeTypeAlias[] {
  return Object.keys(NODE_ALIAS_TO_GWF) as NodeTypeAlias[];
}

export function allPairTypeAliases(): PairTypeAlias[] {
  return Object.keys(PAIR_ALIAS_TO_GWF) as PairTypeAlias[];
}

/* ------------------------------------------------------ alias decomposition */

/** Components of a node alias; `struct` is `not_define` only for `node/-/not_define`. */
export interface ParsedNodeAlias {
  readonly constness: 'const' | 'var' | '-';
  readonly struct: NodeStruct | 'not_define';
}

/** Splits `node/<constness>/<struct>` without string probing at the call sites. */
export function parseNodeAlias(alias: NodeTypeAlias): ParsedNodeAlias {
  const parts = alias.split('/');
  const constness = parts[1];
  return {
    constness: constness === 'const' || constness === 'var' ? constness : '-',
    struct: (parts[2] as NodeStruct | undefined) ?? 'general',
  };
}

export function isVarNodeAlias(alias: NodeTypeAlias): boolean {
  return parseNodeAlias(alias).constness === 'var';
}

export function isNotDefineNodeAlias(alias: NodeTypeAlias): boolean {
  return alias === 'node/-/not_define';
}

export type PairConstness = Constness | 'undef';

/** Components of a pair alias as the renderer and editor need them (see `PairTypeAlias`). */
export interface ParsedPairAlias {
  /** Arc (curved, attaches to an outline) vs. edge (straight, drawn between two objects). */
  readonly accessory: boolean;
  readonly oriented: boolean;
  readonly constness: PairConstness;
  readonly sign: PairSign | 'undef';
  readonly temporal: PairTemporal | 'undef';
}

/** Splits a pair alias into its components; a component the form does not use becomes `undef`. */
export function parsePairAlias(alias: PairTypeAlias): ParsedPairAlias {
  const parts = alias.split('/');
  const constnessRaw = parts[1] ?? '-';
  const signRaw = parts[2] ?? '-';
  const temporalRaw = parts[3] ?? '-';
  return {
    accessory: parts[5] === 'accessory',
    oriented: (parts[4] ?? 'noorient') === 'orient',
    constness: constnessRaw === 'const' || constnessRaw === 'var' ? constnessRaw : 'undef',
    sign: signRaw === 'pos' || signRaw === 'neg' || signRaw === 'fuz' ? signRaw : 'undef',
    temporal: temporalRaw === 'perm' || temporalRaw === 'temp' ? temporalRaw : 'undef',
  };
}
