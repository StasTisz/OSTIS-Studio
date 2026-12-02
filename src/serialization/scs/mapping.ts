/*
 * SCg → SCs mapping tables and lexical rules for sc-machine 0.10.
 *
 * Sources (do not invent syntax):
 * - `standards/scs-grammar/scs.g4`: rule `connector` (non-deprecated alternatives only)
 *   and rule `idtf_lvl1_preffix` (all string literals, deprecated included).
 * - `ostis-ai/sc-machine` 0.10 (`scs_types.cpp`, `scs_parser.cpp`): which connector each
 *   GWF pair/node type corresponds to, `ID_SYSTEM` alphabet, `TypeResolver::IsConst`.
 */

import type { NodeStruct, NodeTypeAlias, PairTypeAlias } from '../../core/types.ts';
import type { ScgContent } from '../../core/model.ts';

/* ------------------------------------------------------------- pairs */

export interface ScsConnectorMapping {
  readonly connector: string;
  readonly warning?: string;
}

/**
 * GWF pair type → SCs connector. Notes from the grammar:
 * - a GWF `arc` with a `temp` component (a general temporal arc in KBE) is `..>` / `..|>`
 *   in 0.10; `~>` means an *actual* temporal arc, so it is not used here.
 * - 0.10 has no temporal fuzzy arc at all, so a `pair` with `fuz` and `temp` components
 *   falls back to a plain fuzzy arc with a warning.
 * - `-/>`, `~/>`, `<>` and `>` do not exist in the 0.10 grammar (deprecated or absent).
 */
export const SCS_CONNECTOR_BY_PAIR: Readonly<Record<PairTypeAlias, ScsConnectorMapping>> = {
  'pair/const/pos/perm/orient/accessory': { connector: '->' },
  'pair/var/pos/perm/orient/accessory': { connector: '_->' },
  'pair/const/neg/perm/orient/accessory': { connector: '-|>' },
  'pair/var/neg/perm/orient/accessory': { connector: '_-|>' },
  'pair/const/fuz/perm/orient/accessory': { connector: '/>' },
  'pair/var/fuz/perm/orient/accessory': { connector: '_/>' },
  'pair/const/pos/temp/orient/accessory': { connector: '..>' },
  'pair/var/pos/temp/orient/accessory': { connector: '_..>' },
  'pair/const/neg/temp/orient/accessory': { connector: '..|>' },
  'pair/var/neg/temp/orient/accessory': { connector: '_..|>' },
  'pair/const/fuz/temp/orient/accessory': {
    connector: '/>',
    warning: "sc-machine 0.10 has no temporal fuzzy arc; exported as const fuzzy arc '/>'",
  },
  'pair/var/fuz/temp/orient/accessory': {
    connector: '_/>',
    warning: "sc-machine 0.10 has no temporal fuzzy arc; exported as var fuzzy arc '_/>'",
  },
  'pair/const/-/-/noorient': { connector: '<=>' },
  'pair/var/-/-/noorient': { connector: '_<=>' },
  'pair/const/-/-/orient': { connector: '=>' },
  'pair/var/-/-/orient': { connector: '_=>' },
  'pair/-/-/-/orient/accessory': { connector: '?.?>' },
  'pair/-/-/-/orient': { connector: '?=>' },
  'pair/-/-/-/noorient': { connector: '?<=>' },
};

export function mapPairToScs(alias: PairTypeAlias): ScsConnectorMapping {
  return SCS_CONNECTOR_BY_PAIR[alias];
}

/* -------------------------------------------------------------- nodes */

export interface ScsNodeMapping {
  readonly keynode: string;
  readonly constancy: 'const' | 'var';
  readonly warning?: string;
}

/**
 * GWF node type → SCs keynode. In 0.10 `sc_node_superclass` replaced the old "abstract"
 * bit (0x1000), so GWF `predmet` nodes map to it; `sc_node_material` covers material
 * nodes. `node/-/not_define` has no constancy in GWF, so it exports as `const` with a
 * warning.
 */
export const SCS_NODE_BY_ALIAS: Readonly<Record<NodeTypeAlias, ScsNodeMapping>> = {
  'node/-/not_define': {
    keynode: 'sc_node',
    constancy: 'const',
    warning: 'Node with unspecified constancy exported as constant sc_node',
  },
  'node/const/general': { keynode: 'sc_node', constancy: 'const' },
  'node/const/abstract': { keynode: 'sc_node_superclass', constancy: 'const' },
  'node/const/material': { keynode: 'sc_node_material', constancy: 'const' },
  'node/const/struct': { keynode: 'sc_node_structure', constancy: 'const' },
  'node/const/tuple': { keynode: 'sc_node_tuple', constancy: 'const' },
  'node/const/role': { keynode: 'sc_node_role_relation', constancy: 'const' },
  'node/const/relation': { keynode: 'sc_node_non_role_relation', constancy: 'const' },
  'node/const/group': { keynode: 'sc_node_class', constancy: 'const' },
  'node/var/general': { keynode: 'sc_node', constancy: 'var' },
  'node/var/abstract': { keynode: 'sc_node_superclass', constancy: 'var' },
  'node/var/material': { keynode: 'sc_node_material', constancy: 'var' },
  'node/var/struct': { keynode: 'sc_node_structure', constancy: 'var' },
  'node/var/tuple': { keynode: 'sc_node_tuple', constancy: 'var' },
  'node/var/role': { keynode: 'sc_node_role_relation', constancy: 'var' },
  'node/var/relation': { keynode: 'sc_node_non_role_relation', constancy: 'var' },
  'node/var/group': { keynode: 'sc_node_class', constancy: 'var' },
};

export function mapNodeToScs(alias: NodeTypeAlias): ScsNodeMapping {
  return SCS_NODE_BY_ALIAS[alias];
}

/* ----------------------------------------------------- grammar constants */

/**
 * Every string literal of rule `idtf_lvl1_preffix` in `scs.g4` — non-deprecated first,
 * then the deprecated block. A user node named like one of these would be parsed as a
 * type prefix, so the resolver must never hand out such names.
 */
export const SCS_RESERVED_KEYNODES: ReadonlySet<string> = new Set([
  'sc_common_edge',
  'sc_common_arc',
  'sc_membership_arc',
  'sc_main_arc',
  'sc_node',
  'sc_link',
  'sc_link_class',
  'sc_node_tuple',
  'sc_node_structure',
  'sc_node_class',
  'sc_node_role_relation',
  'sc_node_non_role_relation',
  'sc_node_superclass',
  'sc_node_material',
  // deprecated
  'sc_edge',
  'sc_edge_ucommon',
  'sc_arc_common',
  'sc_edge_dcommon',
  'sc_arc_main',
  'sc_edge_main',
  'sc_arc_access',
  'sc_edge_access',
  'sc_node_not_binary_tuple',
  'sc_node_struct',
  'sc_node_not_relation',
  'sc_node_norole_relation',
]);

/**
 * Every non-deprecated connector of rule `connector` in `scs.g4`, in rule order.
 * Deprecated (`>`, `<`, `<>`, `_< =`… block) is excluded.
 */
export const SCS_VALID_CONNECTORS: ReadonlySet<string> = new Set([
  '?<=>',
  '?=>',
  '<=?',
  '<=>',
  '_<=>',
  '=>',
  '<=',
  '_=>',
  '<=_',
  '?.?>',
  '<?.?',
  '.?>',
  '<?.',
  '_.?>',
  '<?._',
  '?.>',
  '<.?',
  '?.|>',
  '<|.?',
  '?/>',
  '</?',
  '.>',
  '<.',
  '.|>',
  '<|.',
  '/>',
  '</',
  '_.>',
  '<._',
  '_.|>',
  '<|._',
  '_/>',
  '</_',
  '?-?>',
  '<?-?',
  '?..?>',
  '<?..?',
  '?~?>',
  '<?~?',
  '?%?>',
  '<?%?',
  '?->',
  '<-?',
  '?-|>',
  '<|-?',
  '-?>',
  '<?-',
  '_-?>',
  '<?-_',
  '?..>',
  '<..?',
  '?~>',
  '<~?',
  '?%>',
  '<%?',
  '?..|>',
  '<|..?',
  '?~|>',
  '<|~?',
  '?%|>',
  '<|%?',
  '..?>',
  '<?..',
  '~?>',
  '<?~',
  '%?>',
  '<?%',
  '_..?>',
  '<?.._',
  '_~?>',
  '<?~_',
  '_%?>',
  '<?%_',
  '->',
  '<-',
  '_->',
  '<-_',
  '-|>',
  '<|-',
  '_-|>',
  '<|-_',
  '..>',
  '<..',
  '_..>',
  '<.._',
  '~>',
  '<~',
  '_~>',
  '<~_',
  '%>',
  '<%',
  '_%>',
  '<%_',
  '..|>',
  '<|..',
  '_..|>',
  '<|.._',
  '~|>',
  '<|~',
  '_~|>',
  '<|~_',
  '%|>',
  '<|%',
  '_%|>',
  '<|%_',
]);

/* --------------------------------------------------- lexical rules */

/**
 * True when `idtf` can be a system identifier in SCs 0.10: the `ID_SYSTEM` alphabet is
 * `[a-zA-Z0-9_.]` only, and the reserved spellings (`...`, `_...`, dot-only, underscore
 * without a name) are excluded.
 */
export function isValidScsSystemIdtf(idtf: string): boolean {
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
export function isScsIdtfConst(idtf: string): boolean {
  let i = 0;
  while (i < idtf.length - 1 && idtf[i] === '.') i++;
  return idtf[i] !== '_';
}

/**
 * Escapes the four characters that are special inside `[...]` content. The grammar only
 * allows `\\`, `\[`, `\]` and `\*` as escape sequences, and an unescaped leading `*`
 * would start a contour (`[*`), so all four are always escaped.
 */
export function escapeScsContent(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/\*/g, '\\*');
}

/** Renders node content as an sc-link literal (`[...]` or `_[...]` for var). */
export function formatScsContent(
  content: ScgContent,
  constancy: 'const' | 'var',
): { literal: string; warning?: string } {
  const prefix = constancy === 'var' ? '_' : '';
  if (content.kind === 'empty') throw new Error('Cannot format empty content as sc-link');
  const literal = `${prefix}[${escapeScsContent(content.data)}]`;
  return content.kind === 'data'
    ? { literal, warning: 'Binary content embedded as base64 text in sc-link' }
    : { literal };
}

/* --------------------------------------------------- reverse SCs -> SCg */

const SCS_KEYNODE_TO_STRUCT: Readonly<Record<string, NodeStruct>> = {
  sc_node: 'general',
  sc_node_class: 'group',
  sc_link_class: 'group',
  sc_node_superclass: 'abstract',
  sc_node_structure: 'struct',
  sc_node_struct: 'struct',
  sc_node_tuple: 'tuple',
  sc_node_not_binary_tuple: 'tuple',
  sc_node_role_relation: 'role',
  sc_node_non_role_relation: 'relation',
  sc_node_norole_relation: 'relation',
  sc_node_not_relation: 'relation',
  sc_node_material: 'material',
};

export const SCS_NODE_TYPE_KEYNODES: ReadonlySet<string> = new Set(Object.keys(SCS_KEYNODE_TO_STRUCT));

export function mapScsKeynodeToNodeStruct(keynode: string): NodeStruct | undefined {
  return Object.hasOwn(SCS_KEYNODE_TO_STRUCT, keynode) ? SCS_KEYNODE_TO_STRUCT[keynode] : undefined;
}

export interface ParsedScsConnector {
  readonly type: PairTypeAlias;
  readonly reversed: boolean;
  readonly warning?: string;
}

const SCS_PAIR_CONNECTOR_MAP: Readonly<Record<string, ParsedScsConnector>> = {
  // Binary edges
  '<=>': { type: 'pair/const/-/-/noorient', reversed: false },
  '<>': { type: 'pair/const/-/-/noorient', reversed: false, warning: "Deprecated connector '<>' mapped to '<=>'" },
  '_<=>': { type: 'pair/var/-/-/noorient', reversed: false },
  '?<=>': { type: 'pair/-/-/-/noorient', reversed: false },
  '=>': { type: 'pair/const/-/-/orient', reversed: false },
  '>': { type: 'pair/const/-/-/orient', reversed: false, warning: "Deprecated connector '>' mapped to '=>'" },
  '<=': { type: 'pair/const/-/-/orient', reversed: true },
  '<': { type: 'pair/const/-/-/orient', reversed: true, warning: "Deprecated connector '<' mapped to '<='" },
  '_=>': { type: 'pair/var/-/-/orient', reversed: false },
  '<=_': { type: 'pair/var/-/-/orient', reversed: true },
  '_<=': { type: 'pair/var/-/-/orient', reversed: true, warning: "Deprecated connector '_<=' mapped to '<=_'" },
  '?=>': { type: 'pair/-/-/-/orient', reversed: false },
  '<=?': { type: 'pair/-/-/-/orient', reversed: true },

  // Permanent accessory arcs
  '->': { type: 'pair/const/pos/perm/orient/accessory', reversed: false },
  '<-': { type: 'pair/const/pos/perm/orient/accessory', reversed: true },
  '_->': { type: 'pair/var/pos/perm/orient/accessory', reversed: false },
  '<-_': { type: 'pair/var/pos/perm/orient/accessory', reversed: true },
  '_<-': {
    type: 'pair/var/pos/perm/orient/accessory',
    reversed: true,
    warning: "Deprecated connector '_<-' mapped to '<-_'",
  },
  '-|>': { type: 'pair/const/neg/perm/orient/accessory', reversed: false },
  '<|-': { type: 'pair/const/neg/perm/orient/accessory', reversed: true },
  '_-|>': { type: 'pair/var/neg/perm/orient/accessory', reversed: false },
  '<|-_': { type: 'pair/var/neg/perm/orient/accessory', reversed: true },
  '_<|-': {
    type: 'pair/var/neg/perm/orient/accessory',
    reversed: true,
    warning: "Deprecated connector '_<|-' mapped to '<|-_'",
  },
  '/>': { type: 'pair/const/fuz/perm/orient/accessory', reversed: false },
  '</': { type: 'pair/const/fuz/perm/orient/accessory', reversed: true },
  '_/>': { type: 'pair/var/fuz/perm/orient/accessory', reversed: false },
  '</_': { type: 'pair/var/fuz/perm/orient/accessory', reversed: true },

  // Temporal accessory arcs
  '..>': { type: 'pair/const/pos/temp/orient/accessory', reversed: false },
  '<..': { type: 'pair/const/pos/temp/orient/accessory', reversed: true },
  '~>': { type: 'pair/const/pos/temp/orient/accessory', reversed: false },
  '<~': { type: 'pair/const/pos/temp/orient/accessory', reversed: true },
  '%>': { type: 'pair/const/pos/temp/orient/accessory', reversed: false },
  '<%': { type: 'pair/const/pos/temp/orient/accessory', reversed: true },
  '_..>': { type: 'pair/var/pos/temp/orient/accessory', reversed: false },
  '<.._': { type: 'pair/var/pos/temp/orient/accessory', reversed: true },
  '_~>': { type: 'pair/var/pos/temp/orient/accessory', reversed: false },
  '<~_': { type: 'pair/var/pos/temp/orient/accessory', reversed: true },
  '_<~': {
    type: 'pair/var/pos/temp/orient/accessory',
    reversed: true,
    warning: "Deprecated connector '_<~' mapped to '<~_'",
  },
  '_%>': { type: 'pair/var/pos/temp/orient/accessory', reversed: false },
  '<%_': { type: 'pair/var/pos/temp/orient/accessory', reversed: true },

  '..|>': { type: 'pair/const/neg/temp/orient/accessory', reversed: false },
  '<|..': { type: 'pair/const/neg/temp/orient/accessory', reversed: true },
  '~|>': { type: 'pair/const/neg/temp/orient/accessory', reversed: false },
  '<|~': { type: 'pair/const/neg/temp/orient/accessory', reversed: true },
  '%|>': { type: 'pair/const/neg/temp/orient/accessory', reversed: false },
  '<|%': { type: 'pair/const/neg/temp/orient/accessory', reversed: true },
  '_..|>': { type: 'pair/var/neg/temp/orient/accessory', reversed: false },
  '<|.._': { type: 'pair/var/neg/temp/orient/accessory', reversed: true },
  '_~|>': { type: 'pair/var/neg/temp/orient/accessory', reversed: false },
  '<|~_': { type: 'pair/var/neg/temp/orient/accessory', reversed: true },
  '_<|~': {
    type: 'pair/var/neg/temp/orient/accessory',
    reversed: true,
    warning: "Deprecated connector '_<|~' mapped to '<|~_'",
  },
  '_%|>': { type: 'pair/var/neg/temp/orient/accessory', reversed: false },
  '<|%_': { type: 'pair/var/neg/temp/orient/accessory', reversed: true },

  // Partial / unspecified constancy or positivity accessory connectors from scs.g4
  '.?>': { type: 'pair/const/pos/perm/orient/accessory', reversed: false },
  '<?.': { type: 'pair/const/pos/perm/orient/accessory', reversed: true },
  '_.?>': { type: 'pair/var/pos/perm/orient/accessory', reversed: false },
  '<?._': { type: 'pair/var/pos/perm/orient/accessory', reversed: true },
  '.>': { type: 'pair/const/pos/perm/orient/accessory', reversed: false },
  '<.': { type: 'pair/const/pos/perm/orient/accessory', reversed: true },
  '.|>': { type: 'pair/const/neg/perm/orient/accessory', reversed: false },
  '<|.': { type: 'pair/const/neg/perm/orient/accessory', reversed: true },
  '_.>': { type: 'pair/var/pos/perm/orient/accessory', reversed: false },
  '<._': { type: 'pair/var/pos/perm/orient/accessory', reversed: true },
  '_.|>': { type: 'pair/var/neg/perm/orient/accessory', reversed: false },
  '<|._': { type: 'pair/var/neg/perm/orient/accessory', reversed: true },
};

const SCS_ALL_GRAMMAR_CONNECTORS: readonly string[] = [
  '?<=>',
  '?=>',
  '<=?',
  '<=>',
  '_<=>',
  '=>',
  '<=',
  '_=>',
  '<=_',
  '?.?>',
  '<?.?',
  '.?>',
  '<?.',
  '_.?>',
  '<?._',
  '?.>',
  '<.?',
  '?.|>',
  '<|.?',
  '?/>',
  '</?',
  '.>',
  '<.',
  '.|>',
  '<|.',
  '/>',
  '</',
  '_.>',
  '<._',
  '_.|>',
  '<|._',
  '_/>',
  '</_',
  '?-?>',
  '<?-?',
  '?..?>',
  '<?..?',
  '?~?>',
  '<?~?',
  '?%?>',
  '<?%?',
  '?->',
  '<-?',
  '?-|>',
  '<|-?',
  '-?>',
  '<?-',
  '_-?>',
  '<?-_',
  '?..>',
  '<..?',
  '?~>',
  '<~?',
  '?%>',
  '<%?',
  '?..|>',
  '<|..?',
  '?~|>',
  '<|~?',
  '?%|>',
  '<|%?',
  '..?>',
  '<?..',
  '~?>',
  '<?~',
  '%?>',
  '<?%',
  '_..?>',
  '<?.._',
  '_~?>',
  '<?~_',
  '_%?>',
  '<?%_',
  '->',
  '<-',
  '_->',
  '<-_',
  '-|>',
  '<|-',
  '_-|>',
  '<|-_',
  '..>',
  '<..',
  '_..>',
  '<.._',
  '~>',
  '<~',
  '_~>',
  '<~_',
  '%>',
  '<%',
  '_%>',
  '<%_',
  '..|>',
  '<|..',
  '_..|>',
  '<|.._',
  '~|>',
  '<|~',
  '_~|>',
  '<|~_',
  '%|>',
  '<|%',
  '_%|>',
  '<|%_',
  // Deprecated multi-char (lone `<` and `>` are matched contextually by the parser so `<...>` sets work)
  '<>',
  '_<=',
  '_<-',
  '_<|-',
  '_<~',
  '_<|~',
];

const SCS_GRAMMAR_CONNECTOR_SET: ReadonlySet<string> = new Set([...SCS_ALL_GRAMMAR_CONNECTORS, '<', '>']);

/** All multi-character SCs connectors sorted descending by length for maximal-munch lexing. */
export const SCS_ALL_CONNECTORS_BY_LENGTH: readonly string[] = [...SCS_ALL_GRAMMAR_CONNECTORS].sort(
  (a, b) => b.length - a.length,
);

export function mapScsConnectorToPair(connector: string): ParsedScsConnector | undefined {
  if (Object.hasOwn(SCS_PAIR_CONNECTOR_MAP, connector)) {
    return SCS_PAIR_CONNECTOR_MAP[connector];
  }
  if (!SCS_GRAMMAR_CONNECTOR_SET.has(connector)) return undefined;
  return {
    type: 'pair/-/-/-/orient/accessory',
    reversed: connector.startsWith('<'),
  };
}

/** Strips `[...]` or `![...]!` delimiters and unescapes `\\`, `\[`, `\]`, `\*`. */
export function unescapeScsContent(rawBody: string): string {
  let inner = rawBody;
  if (inner.startsWith('![') && inner.endsWith(']!')) {
    inner = inner.slice(2, -2);
  } else if (inner.startsWith('[') && inner.endsWith(']')) {
    inner = inner.slice(1, -1);
  }
  return inner.replace(/\\([\\[\]*])/g, '$1');
}
