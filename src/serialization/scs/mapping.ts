/*
 * SCg → SCs mapping tables and lexical rules for sc-machine 0.10.
 *
 * Sources (do not invent syntax):
 * - `standards/scs-grammar/scs.g4`: rule `connector` and rule `idtf_lvl1_preffix`.
 * - `src/serialization/scs/connectorTable.ts`: complete 105-connector bijective table.
 * - `ostis-ai/sc-machine` 0.10 (`scs_types.cpp`, `scs_parser.cpp`): `ID_SYSTEM` alphabet,
 *   `TypeResolver::IsConst`, node/link keynode compatibility.
 */

import { isSystemIdtfConst, isValidSystemIdtf, type ScgContent } from '../../core/model.ts';
import { ScType, decomposeConnectorScType, decomposeNodeScType, type ScNodeSemantic } from '../../core/types.ts';
import {
  SC_TYPE_TO_SCS_CONNECTOR,
  SCS_ALL_CONNECTORS_BY_LENGTH,
  SCS_VALID_CONNECTORS,
  mapScsConnectorToPair,
  type ParsedScsConnector,
} from './connectorTable.ts';

export {
  SC_TYPE_TO_SCS_CONNECTOR,
  SCS_ALL_CONNECTORS_BY_LENGTH,
  SCS_VALID_CONNECTORS,
  mapScsConnectorToPair,
  type ParsedScsConnector,
};

/* ------------------------------------------------------------- pairs */

/** Forward SCs connector spelling and optional downgrade warning produced by `mapPairToScs`. */
export interface ScsConnectorMapping {
  readonly connector: string;
  readonly warning?: string;
}

/**
 * Complete lossless map of all 54 canonical 16-bit connector bitmasks in OSTIS 0.10 to their
 * canonical forward SCs connectors (`connectorTable.ts`).
 */
export const SCS_CONNECTOR_BY_PAIR: ReadonlyMap<number, ScsConnectorMapping> = (() => {
  const map = new Map<number, ScsConnectorMapping>();
  for (const [scType, connector] of SC_TYPE_TO_SCS_CONNECTOR) {
    map.set(scType, { connector });
  }
  return map;
})();

/** Maps an OSTIS 0.10 connector `ScType` bitmask to its canonical forward SCs connector spelling. */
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

/** SCs structural keynode (`sc_node_*` / `sc_link*`) and constancy derived from a node `ScType`. */
export interface ScsNodeMapping {
  readonly keynode: string;
  readonly constancy: 'const' | 'var';
  readonly warning?: string;
}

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

/** Maps an OSTIS 0.10 node `ScType` bitmask to its SCs structural keynode and constancy. */
export function mapNodeToScs(scType: number): ScsNodeMapping {
  const { constancy, semantic, isLink } = decomposeNodeScType(scType);
  const keynode = isLink ? (semantic === 'class' ? 'sc_link_class' : 'sc_link') : SCS_KEYNODE_BY_SEMANTIC[semantic];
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

/** Deprecated 0.6 level-1 prefixes mapped to their canonical OSTIS 0.10 keynodes. */
export const SCS_DEPRECATED_KEYNODES: Readonly<Record<string, string>> = {
  sc_edge: 'sc_common_edge',
  sc_edge_ucommon: 'sc_common_edge',
  sc_arc_common: 'sc_common_arc',
  sc_edge_dcommon: 'sc_common_arc',
  sc_arc_main: 'sc_main_arc',
  sc_edge_main: 'sc_main_arc',
  sc_arc_access: 'sc_membership_arc',
  sc_edge_access: 'sc_membership_arc',
  sc_node_not_binary_tuple: 'sc_node_tuple',
  sc_node_struct: 'sc_node_structure',
  sc_node_not_relation: 'sc_node_class',
  sc_node_norole_relation: 'sc_node_non_role_relation',
};

/** True when `name` is a deprecated 0.6 level-1 prefix keynode. */
export function isDeprecatedReservedKeynode(name: string): boolean {
  return Object.hasOwn(SCS_DEPRECATED_KEYNODES, name);
}

/** True when `name` is an active (non-deprecated) OSTIS 0.10 keynode from `idtf_lvl1_preffix`. */
export function isActiveReservedKeynode(name: string): boolean {
  return SCS_RESERVED_KEYNODES.has(name) && !Object.hasOwn(SCS_DEPRECATED_KEYNODES, name);
}

/* --------------------------------------------------- lexical rules */

/**
 * True when `idtf` can be a system identifier in SCs 0.10: the `ID_SYSTEM` alphabet is
 * `[a-zA-Z0-9_.]` only, and the reserved spellings (`...`, `_...`, dot-only, underscore
 * without a name) are excluded.
 */
export function isValidScsSystemIdtf(idtf: string): boolean {
  return isValidSystemIdtf(idtf);
}

/**
 * Whether a system identifier denotes a `const` element — exactly
 * `TypeResolver::IsConst` from sc-machine: skip the leading dots, then the identifier is
 * `var` iff the first remaining character is `_`.
 */
export function isScsIdtfConst(idtf: string): boolean {
  return isSystemIdtfConst(idtf);
}

/**
 * Escapes the four characters that are special inside `[...]` content. The grammar only
 * allows `\\`, `\[`, `\]` and `\*` as escape sequences, and an unescaped leading `*`
 * would start a contour (`[*`), so all four are always escaped.
 */
export function escapeScsContent(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/\*/g, '\\*');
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

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * True when `data` can be safely serialized as an SCs `"..."` URL literal (`LINK` rule in `scs.g4`):
 * must carry a `scheme://` prefix (required by `sc-builder@0.10.2`), contain no CR/LF, and not end
 * with `\` (ANTLR's `LINK` rule has no `\\` escape, so a trailing `\` would fuse with the closing `"`).
 */
export function isValidScsUrlLiteral(data: string): boolean {
  return URL_SCHEME_RE.test(data) && !/[\r\n]/.test(data) && !data.endsWith('\\');
}

/** Renders node content as an sc-link literal (`[...]`, `_[...]` for var, or `"..."` for url). */
export function formatScsContent(
  content: ScgContent,
  constancy: 'const' | 'var',
): { literal: string; warning?: string } {
  if (content.kind === 'empty') throw new Error('Cannot format empty content as sc-link');
  if (content.kind === 'url') {
    if (!isValidScsUrlLiteral(content.data)) {
      const prefix = constancy === 'var' ? '_' : '';
      return {
        literal: `${prefix}[${escapeScsContent(content.data)}]`,
        warning: `URL sc-link "${content.data}" is not a valid SCs "..." literal; exported as string content`,
      };
    }
    const literal = `"${content.data.replace(/"/g, '\\"')}"`;
    return constancy === 'var'
      ? { literal, warning: 'URL sc-link literals ("...") in SCs are constant; constancy downgraded to const' }
      : { literal };
  }
  const prefix = constancy === 'var' ? '_' : '';
  const literal = `${prefix}[${escapeScsContent(content.data)}]`;
  return content.kind === 'data'
    ? { literal, warning: 'Binary content embedded as base64 text in sc-link' }
    : { literal };
}

/* --------------------------------------------------- reverse SCs -> SCg */

const SCS_KEYNODE_TO_STRUCT: Readonly<Record<string, ScNodeSemantic>> = {
  sc_node: 'general',
  sc_link: 'general',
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
  sc_node_not_relation: 'class',
  sc_node_material: 'material',
};

const SCS_KEYNODE_TO_SC_TYPE: Readonly<Record<string, number>> = {
  sc_node: ScType.Node.value,
  sc_link: ScType.NodeLink.value,
  sc_link_class: ScType.NodeLinkClass.value,
  sc_node_class: ScType.NodeClass.value,
  sc_node_superclass: ScType.NodeSuperclass.value,
  sc_node_structure: ScType.NodeStructure.value,
  sc_node_struct: ScType.NodeStructure.value,
  sc_node_tuple: ScType.NodeTuple.value,
  sc_node_not_binary_tuple: ScType.NodeTuple.value,
  sc_node_role_relation: ScType.NodeRole.value,
  sc_node_non_role_relation: ScType.NodeNonRole.value,
  sc_node_norole_relation: ScType.NodeNonRole.value,
  sc_node_not_relation: ScType.NodeClass.value,
  sc_node_material: ScType.NodeMaterial.value,
};

/** Set of all active and deprecated SCs node/link type-declaration keynode spellings. */
export const SCS_NODE_TYPE_KEYNODES: ReadonlySet<string> = new Set(Object.keys(SCS_KEYNODE_TO_SC_TYPE));

/** Resolves an SCs structural keynode spelling to its `ScNodeSemantic` class, if recognized. */
export function mapScsKeynodeToNodeStruct(keynode: string): ScNodeSemantic | undefined {
  return Object.hasOwn(SCS_KEYNODE_TO_STRUCT, keynode) ? SCS_KEYNODE_TO_STRUCT[keynode] : undefined;
}

/** Resolves an SCs structural keynode spelling to its constancy-free OSTIS 0.10 `ScType` bitmask. */
export function mapScsKeynodeToScType(keynode: string): number | undefined {
  return Object.hasOwn(SCS_KEYNODE_TO_SC_TYPE, keynode) ? SCS_KEYNODE_TO_SC_TYPE[keynode] : undefined;
}
