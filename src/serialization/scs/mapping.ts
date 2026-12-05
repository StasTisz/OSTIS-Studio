/*
 * SCg → SCs mapping tables and lexical rules for sc-machine 0.10.
 *
 * Sources (do not invent syntax):
 * - `standards/scs-grammar/scs.g4`: rule `connector` (non-deprecated alternatives only)
 *   and rule `idtf_lvl1_preffix` (all string literals, deprecated included).
 * - `ostis-ai/sc-machine` 0.10 (`scs_types.cpp`, `scs_parser.cpp`): which connector each
 *   GWF pair/node type corresponds to, `ID_SYSTEM` alphabet, `TypeResolver::IsConst`.
 */

import { ScType, decomposeConnectorScType, decomposeNodeScType, type ScNodeSemantic } from '../../core/types.ts';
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
export const SCS_CONNECTOR_BY_PAIR: ReadonlyMap<number, ScsConnectorMapping> = new Map<number, ScsConnectorMapping>([
  [ScType.ConstPermPosArc.value, { connector: '->' }],
  [ScType.VarPermPosArc.value, { connector: '_->' }],
  [ScType.ConstPermNegArc.value, { connector: '-|>' }],
  [ScType.VarPermNegArc.value, { connector: '_-|>' }],
  [ScType.ConstFuzArc.value, { connector: '/>' }],
  [ScType.VarFuzArc.value, { connector: '_/>' }],
  [ScType.ConstTempPosArc.value, { connector: '..>' }],
  [ScType.VarTempPosArc.value, { connector: '_..>' }],
  [ScType.ConstActualTempPosArc.value, { connector: '~>' }],
  [ScType.VarActualTempPosArc.value, { connector: '_~>' }],
  [ScType.ConstInactualTempPosArc.value, { connector: '%>' }],
  [ScType.VarInactualTempPosArc.value, { connector: '_%>' }],
  [ScType.ConstTempNegArc.value, { connector: '..|>' }],
  [ScType.VarTempNegArc.value, { connector: '_..|>' }],
  [ScType.ConstActualTempNegArc.value, { connector: '~|>' }],
  [ScType.VarActualTempNegArc.value, { connector: '_~|>' }],
  [ScType.ConstInactualTempNegArc.value, { connector: '%|>' }],
  [ScType.VarInactualTempNegArc.value, { connector: '_%|>' }],
  [ScType.ConstCommonEdge.value, { connector: '<=>' }],
  [ScType.VarCommonEdge.value, { connector: '_<=>' }],
  [ScType.ConstCommonArc.value, { connector: '=>' }],
  [ScType.VarCommonArc.value, { connector: '_=>' }],
  [ScType.MembershipArc.value, { connector: '?.?>' }],
  [ScType.CommonArc.value, { connector: '?=>' }],
  [ScType.CommonEdge.value, { connector: '?<=>' }],
]);

export function mapPairToScs(scType: number, legacyTemporalFuzzy = false): ScsConnectorMapping {
  const isVar = ScType.from(scType).isVar();
  if (legacyTemporalFuzzy) {
    return isVar
      ? {
          connector: '_/>',
          warning: "sc-machine 0.10 has no temporal fuzzy arc; exported as var fuzzy arc '_/>'",
        }
      : {
          connector: '/>',
          warning: "sc-machine 0.10 has no temporal fuzzy arc; exported as const fuzzy arc '/>'",
        };
  }
  const exact = SCS_CONNECTOR_BY_PAIR.get(scType);
  if (exact !== undefined) return exact;

  const d = decomposeConnectorScType(scType);
  if (d.kind === 'common_edge') return { connector: '?<=>' };
  if (d.kind === 'common_arc') return { connector: '?=>' };
  return { connector: '?.?>' };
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
const SCS_KEYNODE_BY_SEMANTIC: Readonly<Record<ScNodeSemantic, string>> = {
  general: 'sc_node',
  superclass: 'sc_node_superclass',
  material: 'sc_node_material',
  structure: 'sc_node_structure',
  tuple: 'sc_node_tuple',
  role: 'sc_node_role_relation',
  non_role: 'sc_node_non_role_relation',
  class: 'sc_node_class',
};

export function mapNodeToScs(scType: number): ScsNodeMapping {
  const { constancy, semantic } = decomposeNodeScType(scType);
  const keynode = SCS_KEYNODE_BY_SEMANTIC[semantic];
  if (constancy === 'unspecified') {
    return {
      keynode,
      constancy: 'const',
      warning: 'Node with unspecified constancy exported as constant sc_node',
    };
  }
  return { keynode, constancy };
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

const SCS_KEYNODE_TO_STRUCT: Readonly<Record<string, ScNodeSemantic>> = {
  sc_node: 'general',
  sc_node_class: 'class',
  sc_link_class: 'class',
  sc_node_superclass: 'superclass',
  sc_node_structure: 'structure',
  sc_node_struct: 'structure',
  sc_node_tuple: 'tuple',
  sc_node_not_binary_tuple: 'tuple',
  sc_node_role_relation: 'role',
  sc_node_non_role_relation: 'non_role',
  sc_node_norole_relation: 'non_role',
  sc_node_not_relation: 'non_role',
  sc_node_material: 'material',
};

export const SCS_NODE_TYPE_KEYNODES: ReadonlySet<string> = new Set(Object.keys(SCS_KEYNODE_TO_STRUCT));

export function mapScsKeynodeToNodeStruct(keynode: string): ScNodeSemantic | undefined {
  return Object.hasOwn(SCS_KEYNODE_TO_STRUCT, keynode) ? SCS_KEYNODE_TO_STRUCT[keynode] : undefined;
}

export interface ParsedScsConnector {
  readonly scType: number;
  readonly reversed: boolean;
  readonly warning?: string;
}

const SCS_PAIR_CONNECTOR_MAP: Readonly<Record<string, ParsedScsConnector>> = {
  // Binary edges
  '<=>': { scType: ScType.ConstCommonEdge.value, reversed: false },
  '<>': { scType: ScType.ConstCommonEdge.value, reversed: false, warning: "Deprecated connector '<>' mapped to '<=>'" },
  '_<=>': { scType: ScType.VarCommonEdge.value, reversed: false },
  '?<=>': { scType: ScType.CommonEdge.value, reversed: false },
  '=>': { scType: ScType.ConstCommonArc.value, reversed: false },
  '>': { scType: ScType.ConstCommonArc.value, reversed: false, warning: "Deprecated connector '>' mapped to '=>'" },
  '<=': { scType: ScType.ConstCommonArc.value, reversed: true },
  '<': { scType: ScType.ConstCommonArc.value, reversed: true, warning: "Deprecated connector '<' mapped to '<='" },
  '_=>': { scType: ScType.VarCommonArc.value, reversed: false },
  '<=_': { scType: ScType.VarCommonArc.value, reversed: true },
  '_<=': {
    scType: ScType.VarCommonArc.value,
    reversed: true,
    warning: "Deprecated connector '_<=' mapped to '<=_'",
  },
  '?=>': { scType: ScType.CommonArc.value, reversed: false },
  '<=?': { scType: ScType.CommonArc.value, reversed: true },

  // Permanent accessory arcs
  '->': { scType: ScType.ConstPermPosArc.value, reversed: false },
  '<-': { scType: ScType.ConstPermPosArc.value, reversed: true },
  '_->': { scType: ScType.VarPermPosArc.value, reversed: false },
  '<-_': { scType: ScType.VarPermPosArc.value, reversed: true },
  '_<-': {
    scType: ScType.VarPermPosArc.value,
    reversed: true,
    warning: "Deprecated connector '_<-' mapped to '<-_'",
  },
  '-|>': { scType: ScType.ConstPermNegArc.value, reversed: false },
  '<|-': { scType: ScType.ConstPermNegArc.value, reversed: true },
  '_-|>': { scType: ScType.VarPermNegArc.value, reversed: false },
  '<|-_': { scType: ScType.VarPermNegArc.value, reversed: true },
  '_<|-': {
    scType: ScType.VarPermNegArc.value,
    reversed: true,
    warning: "Deprecated connector '_<|-' mapped to '<|-_'",
  },
  '/>': { scType: ScType.ConstFuzArc.value, reversed: false },
  '</': { scType: ScType.ConstFuzArc.value, reversed: true },
  '_/>': { scType: ScType.VarFuzArc.value, reversed: false },
  '</_': { scType: ScType.VarFuzArc.value, reversed: true },

  // Temporal accessory arcs (Step 1.4 will preserve ~> / %> actuality bitmasks)
  '..>': { scType: ScType.ConstTempPosArc.value, reversed: false },
  '<..': { scType: ScType.ConstTempPosArc.value, reversed: true },
  '~>': { scType: ScType.ConstTempPosArc.value, reversed: false },
  '<~': { scType: ScType.ConstTempPosArc.value, reversed: true },
  '%>': { scType: ScType.ConstTempPosArc.value, reversed: false },
  '<%': { scType: ScType.ConstTempPosArc.value, reversed: true },
  '_..>': { scType: ScType.VarTempPosArc.value, reversed: false },
  '<.._': { scType: ScType.VarTempPosArc.value, reversed: true },
  '_~>': { scType: ScType.VarTempPosArc.value, reversed: false },
  '<~_': { scType: ScType.VarTempPosArc.value, reversed: true },
  '_<~': {
    scType: ScType.VarTempPosArc.value,
    reversed: true,
    warning: "Deprecated connector '_<~' mapped to '<~_'",
  },
  '_%>': { scType: ScType.VarTempPosArc.value, reversed: false },
  '<%_': { scType: ScType.VarTempPosArc.value, reversed: true },

  '..|>': { scType: ScType.ConstTempNegArc.value, reversed: false },
  '<|..': { scType: ScType.ConstTempNegArc.value, reversed: true },
  '~|>': { scType: ScType.ConstTempNegArc.value, reversed: false },
  '<|~': { scType: ScType.ConstTempNegArc.value, reversed: true },
  '%|>': { scType: ScType.ConstTempNegArc.value, reversed: false },
  '<|%': { scType: ScType.ConstTempNegArc.value, reversed: true },
  '_..|>': { scType: ScType.VarTempNegArc.value, reversed: false },
  '<|.._': { scType: ScType.VarTempNegArc.value, reversed: true },
  '_~|>': { scType: ScType.VarTempNegArc.value, reversed: false },
  '<|~_': { scType: ScType.VarTempNegArc.value, reversed: true },
  '_<|~': {
    scType: ScType.VarTempNegArc.value,
    reversed: true,
    warning: "Deprecated connector '_<|~' mapped to '<|~_'",
  },
  '_%|>': { scType: ScType.VarTempNegArc.value, reversed: false },
  '<|%_': { scType: ScType.VarTempNegArc.value, reversed: true },

  // Partial / unspecified constancy or positivity accessory connectors from scs.g4 (overhauled in Step 1.4)
  '.?>': { scType: ScType.ConstPermPosArc.value, reversed: false },
  '<?.': { scType: ScType.ConstPermPosArc.value, reversed: true },
  '_.?>': { scType: ScType.VarPermPosArc.value, reversed: false },
  '<?._': { scType: ScType.VarPermPosArc.value, reversed: true },
  '.>': { scType: ScType.ConstPermPosArc.value, reversed: false },
  '<.': { scType: ScType.ConstPermPosArc.value, reversed: true },
  '.|>': { scType: ScType.ConstPermNegArc.value, reversed: false },
  '<|.': { scType: ScType.ConstPermNegArc.value, reversed: true },
  '_.>': { scType: ScType.VarPermPosArc.value, reversed: false },
  '<._': { scType: ScType.VarPermPosArc.value, reversed: true },
  '_.|>': { scType: ScType.VarPermNegArc.value, reversed: false },
  '<|._': { scType: ScType.VarPermNegArc.value, reversed: true },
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
    scType: ScType.MembershipArc.value,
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
