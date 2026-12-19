/*
 * Legacy KBE GWF 1.6 / 2.0 type mapping tables isolated at the GWF serialization boundary.
 * Nothing outside `src/serialization/gwf/` should import this module.
 */

import {
  SC_TYPE_NODE,
  SC_TYPE_NODE_LINK,
  ScType,
  decomposeConnectorScType,
  decomposeNodeScType,
  syncNodeLinkBit,
  type ScNodeSemantic,
} from '../../core/types.ts';

/** Result of mapping a legacy GWF `<node type="...">` string to an OSTIS 0.10 `ScType` bitmask. */
export interface GwfNodeMappingResult {
  readonly scType: number;
  readonly warning?: string;
}

/** Result of mapping a legacy GWF `<arc>` / `<pair>` type string to an OSTIS 0.10 `ScType` bitmask. */
export interface GwfPairMappingResult {
  readonly scType: number;
  readonly legacyTemporalFuzzy?: true;
  readonly warning?: string;
}

const NODE_GWF_TO_SC_TYPE: Readonly<Record<string, number>> = {
  // GWF unspecified constancy maps to `ScType.Node` (0x1)
  'node/-/not_define': ScType.Node.value,
  'node/const/not_define': ScType.Node.value,
  'node/meta/not_define': ScType.Node.value,

  // Constant nodes (GWF 1.6 / 2.0 + legacy KBE internal alias forms)
  'node/const/general': ScType.ConstNode.value,
  'node/const/general_node': ScType.ConstNode.value,
  'node/const/abstract': ScType.ConstNodeSuperclass.value,
  'node/const/predmet': ScType.ConstNodeSuperclass.value,
  'node/const/material': ScType.ConstNodeMaterial.value,
  'node/const/struct': ScType.ConstNodeStructure.value,
  'node/const/nopredmet': ScType.ConstNodeStructure.value,
  'node/const/tuple': ScType.ConstNodeTuple.value,
  'node/const/symmetry': ScType.ConstNodeTuple.value,
  'node/const/asymmetry': ScType.ConstNodeTuple.value,
  'node/const/role': ScType.ConstNodeRole.value,
  'node/const/attribute': ScType.ConstNodeRole.value,
  'node/const/relation': ScType.ConstNodeNonRole.value,
  'node/const/atom': ScType.ConstNodeClass.value,
  'node/const/group': ScType.ConstNodeClass.value,

  // Variable (and meta → var) nodes
  'node/var/not_define': ScType.VarNode.value,
  'node/var/general': ScType.VarNode.value,
  'node/var/general_node': ScType.VarNode.value,
  'node/var/abstract': ScType.VarNodeSuperclass.value,
  'node/var/predmet': ScType.VarNodeSuperclass.value,
  'node/var/material': ScType.VarNodeMaterial.value,
  'node/var/struct': ScType.VarNodeStructure.value,
  'node/var/nopredmet': ScType.VarNodeStructure.value,
  'node/var/tuple': ScType.VarNodeTuple.value,
  'node/var/symmetry': ScType.VarNodeTuple.value,
  'node/var/asymmetry': ScType.VarNodeTuple.value,
  'node/var/role': ScType.VarNodeRole.value,
  'node/var/attribute': ScType.VarNodeRole.value,
  'node/var/relation': ScType.VarNodeNonRole.value,
  'node/var/atom': ScType.VarNodeClass.value,
  'node/var/group': ScType.VarNodeClass.value,

  'node/meta/general_node': ScType.VarNode.value,
  'node/meta/predmet': ScType.VarNodeSuperclass.value,
  'node/meta/nopredmet': ScType.VarNodeStructure.value,
  'node/meta/symmetry': ScType.VarNodeTuple.value,
  'node/meta/asymmetry': ScType.VarNodeTuple.value,
  'node/meta/attribute': ScType.VarNodeRole.value,
  'node/meta/relation': ScType.VarNodeNonRole.value,
  'node/meta/atom': ScType.VarNodeClass.value,
  'node/meta/group': ScType.VarNodeClass.value,
};

const NODE_SEMANTIC_TO_GWF_SUFFIX: Readonly<Record<ScNodeSemantic, string>> = {
  general: 'general_node',
  superclass: 'predmet',
  material: 'material',
  structure: 'nopredmet',
  tuple: 'asymmetry',
  role: 'attribute',
  non_role: 'relation',
  class: 'group',
};

const NODE_STRUCT_SYNONYMS: Readonly<Record<string, ScNodeSemantic>> = {
  general: 'general',
  general_node: 'general',
  abstract: 'superclass',
  predmet: 'superclass',
  super_group: 'superclass',
  superclass: 'superclass',
  material: 'material',
  struct: 'structure',
  nopredmet: 'structure',
  structure: 'structure',
  tuple: 'tuple',
  symmetry: 'tuple',
  asymmetry: 'tuple',
  role: 'role',
  attribute: 'role',
  relation: 'non_role',
  group: 'class',
  atom: 'class',
  class: 'class',
};

function makeNodeScType(constancy: 'const' | 'var', semantic: ScNodeSemantic): number {
  const constBit = constancy === 'const' ? ScType.Const.value : ScType.Var.value;
  switch (semantic) {
    case 'general':
      return SC_TYPE_NODE | constBit;
    case 'tuple':
      return ScType.NodeTuple.value | constBit;
    case 'structure':
      return ScType.NodeStructure.value | constBit;
    case 'role':
      return ScType.NodeRole.value | constBit;
    case 'non_role':
      return ScType.NodeNonRole.value | constBit;
    case 'class':
      return ScType.NodeClass.value | constBit;
    case 'superclass':
      return ScType.NodeSuperclass.value | constBit;
    case 'material':
      return ScType.NodeMaterial.value | constBit;
  }
}

const PAIR_GWF_TO_SC_TYPE: Readonly<Record<string, GwfPairMappingResult>> = {
  'arc/-/-': { scType: ScType.MembershipArc.value },
  'pair/noorient': { scType: ScType.CommonEdge.value },
  'pair/orient': { scType: ScType.CommonArc.value },

  'arc/const/pos': { scType: ScType.ConstPermPosArc.value },
  'arc/var/pos': { scType: ScType.VarPermPosArc.value },
  'arc/meta/pos': { scType: ScType.VarPermPosArc.value },
  'arc/const/neg': { scType: ScType.ConstPermNegArc.value },
  'arc/var/neg': { scType: ScType.VarPermNegArc.value },
  'arc/meta/neg': { scType: ScType.VarPermNegArc.value },
  'arc/const/fuz': { scType: ScType.ConstFuzArc.value },
  'arc/var/fuz': { scType: ScType.VarFuzArc.value },
  'arc/meta/fuz': { scType: ScType.VarFuzArc.value },

  'arc/const/pos/temp': { scType: ScType.ConstTempPosArc.value },
  'arc/var/pos/temp': { scType: ScType.VarTempPosArc.value },
  'arc/meta/pos/temp': { scType: ScType.VarTempPosArc.value },
  'arc/const/neg/temp': { scType: ScType.ConstTempNegArc.value },
  'arc/var/neg/temp': { scType: ScType.VarTempNegArc.value },
  'arc/meta/neg/temp': { scType: ScType.VarTempNegArc.value },

  'arc/const/fuz/temp': {
    scType: ScType.ConstFuzArc.value,
    legacyTemporalFuzzy: true,
    warning:
      'Legacy GWF temporal fuzzy arc "arc/const/fuz/temp" has no equivalent in OSTIS 0.10; loaded as ConstFuzArc',
  },
  'arc/var/fuz/temp': {
    scType: ScType.VarFuzArc.value,
    legacyTemporalFuzzy: true,
    warning: 'Legacy GWF temporal fuzzy arc "arc/var/fuz/temp" has no equivalent in OSTIS 0.10; loaded as VarFuzArc',
  },
  'arc/meta/fuz/temp': {
    scType: ScType.VarFuzArc.value,
    legacyTemporalFuzzy: true,
    warning: 'Legacy GWF temporal fuzzy arc "arc/meta/fuz/temp" has no equivalent in OSTIS 0.10; loaded as VarFuzArc',
  },

  'pair/const/synonym': { scType: ScType.ConstCommonEdge.value },
  'pair/var/noorient': { scType: ScType.VarCommonEdge.value },
  'pair/meta/noorient': { scType: ScType.VarCommonEdge.value },
  'pair/const/orient': { scType: ScType.ConstCommonArc.value },
  'pair/var/orient': { scType: ScType.VarCommonArc.value },
  'pair/meta/orient': { scType: ScType.VarCommonArc.value },

  'pair/rail/noorient': { scType: ScType.VarCommonEdge.value },
  'pair/rail/orient': { scType: ScType.VarCommonArc.value },
  'pair/rail2/noorient': { scType: ScType.VarCommonEdge.value },
  'pair/rail2/orient': { scType: ScType.VarCommonArc.value },

  // KBE internal 5/6-part canonical strings
  'pair/-/-/-/orient/accessory': { scType: ScType.MembershipArc.value },
  'pair/-/-/-/noorient': { scType: ScType.CommonEdge.value },
  'pair/-/-/-/orient': { scType: ScType.CommonArc.value },
  'pair/const/pos/perm/orient/accessory': { scType: ScType.ConstPermPosArc.value },
  'pair/var/pos/perm/orient/accessory': { scType: ScType.VarPermPosArc.value },
  'pair/const/neg/perm/orient/accessory': { scType: ScType.ConstPermNegArc.value },
  'pair/var/neg/perm/orient/accessory': { scType: ScType.VarPermNegArc.value },
  'pair/const/fuz/perm/orient/accessory': { scType: ScType.ConstFuzArc.value },
  'pair/var/fuz/perm/orient/accessory': { scType: ScType.VarFuzArc.value },
  'pair/const/pos/temp/orient/accessory': { scType: ScType.ConstTempPosArc.value },
  'pair/var/pos/temp/orient/accessory': { scType: ScType.VarTempPosArc.value },
  'pair/const/neg/temp/orient/accessory': { scType: ScType.ConstTempNegArc.value },
  'pair/var/neg/temp/orient/accessory': { scType: ScType.VarTempNegArc.value },
  'pair/const/fuz/temp/orient/accessory': {
    scType: ScType.ConstFuzArc.value,
    legacyTemporalFuzzy: true,
    warning:
      'Legacy GWF temporal fuzzy arc "pair/const/fuz/temp/orient/accessory" has no equivalent in OSTIS 0.10; loaded as ConstFuzArc',
  },
  'pair/var/fuz/temp/orient/accessory': {
    scType: ScType.VarFuzArc.value,
    legacyTemporalFuzzy: true,
    warning:
      'Legacy GWF temporal fuzzy arc "pair/var/fuz/temp/orient/accessory" has no equivalent in OSTIS 0.10; loaded as VarFuzArc',
  },
  'pair/const/-/-/noorient': { scType: ScType.ConstCommonEdge.value },
  'pair/var/-/-/noorient': { scType: ScType.VarCommonEdge.value },
  'pair/const/-/-/orient': { scType: ScType.ConstCommonArc.value },
  'pair/var/-/-/orient': { scType: ScType.VarCommonArc.value },
};

/** Parses a legacy GWF 1.6/2.0 node type string into its canonical OSTIS 0.10 `ScType` bitmask. */
export function gwfNodeTypeToScType(gwfType: string, hasContent = false): GwfNodeMappingResult | undefined {
  let base: number | undefined;
  if (Object.hasOwn(NODE_GWF_TO_SC_TYPE, gwfType)) {
    base = NODE_GWF_TO_SC_TYPE[gwfType];
  } else {
    // Modern KBE (GWF 2.0) encodes a 4-part type with temporal segment: `node/<const>/<perm|temp|->/<struct>`
    const parts = gwfType.split('/');
    if (parts.length !== 4 || parts[0] !== 'node') return undefined;
    const rawConst = parts[1];
    const rawTemporal = parts[2];
    const rawStruct = parts[3];
    if (rawConst === undefined || rawStruct === undefined) return undefined;
    if (rawTemporal !== 'perm' && rawTemporal !== 'temp' && rawTemporal !== '-') return undefined;

    if (rawStruct === 'not_define') {
      if (rawConst !== 'const' && rawConst !== 'var' && rawConst !== 'meta' && rawConst !== '-') return undefined;
      base = rawConst === 'var' ? ScType.VarNode.value : ScType.Node.value;
    } else {
      const semantic = Object.hasOwn(NODE_STRUCT_SYNONYMS, rawStruct) ? NODE_STRUCT_SYNONYMS[rawStruct] : undefined;
      if (semantic === undefined) return undefined;
      const constancy = rawConst === 'const' ? 'const' : rawConst === 'var' || rawConst === 'meta' ? 'var' : undefined;
      if (constancy === undefined) return undefined;
      base = makeNodeScType(constancy, semantic);
    }
  }

  if (base === undefined) return undefined;
  return { scType: syncNodeLinkBit(base, hasContent, false) };
}

/** Formats an OSTIS 0.10 node `ScType` bitmask as a legacy GWF `<node type="...">` string with downgrade warnings. */
export function scTypeToGwfNodeType(bits: number): { readonly gwfType: string; readonly warning?: string } {
  const { constancy, semantic } = decomposeNodeScType(bits);
  if (constancy === 'unspecified') {
    if (semantic !== 'general') {
      return {
        gwfType: 'node/-/not_define',
        warning: `Node scType 0x${bits.toString(16)} has unspecified constancy; exported to GWF as "node/-/not_define"`,
      };
    }
    return { gwfType: 'node/-/not_define' };
  }
  return { gwfType: `node/${constancy}/${NODE_SEMANTIC_TO_GWF_SUFFIX[semantic]}` };
}

/** Parses a legacy GWF 1.6/2.0 `<arc>` or `<pair>` type string into an OSTIS 0.10 connector `ScType`. */
export function gwfPairTypeToScType(gwfType: string): GwfPairMappingResult | undefined {
  if (Object.hasOwn(PAIR_GWF_TO_SC_TYPE, gwfType)) return PAIR_GWF_TO_SC_TYPE[gwfType];

  // Modern KBE (GWF 2.0) uses `/membership` instead of `/accessory` and includes `perm` on edges.
  const normalized = gwfType.endsWith('/membership') ? `${gwfType.slice(0, -'/membership'.length)}/accessory` : gwfType;
  if (Object.hasOwn(PAIR_GWF_TO_SC_TYPE, normalized)) return PAIR_GWF_TO_SC_TYPE[normalized];

  const parts = normalized.split('/');
  if (parts[0] !== 'pair') return undefined;

  const rawConst = parts[1];
  const constancy =
    rawConst === 'const'
      ? 'const'
      : rawConst === 'var' || rawConst === 'meta'
        ? 'var'
        : rawConst === '-'
          ? '-'
          : undefined;
  if (constancy === undefined) return undefined;

  const rawTemporal = parts[3];
  const validTemporal = rawTemporal === '-' || rawTemporal === 'perm' || rawTemporal === 'temp';

  if (parts.length === 5 && parts[2] === '-' && validTemporal && (parts[4] === 'orient' || parts[4] === 'noorient')) {
    const candidate = `pair/${constancy}/-/-/${parts[4]}`;
    return Object.hasOwn(PAIR_GWF_TO_SC_TYPE, candidate) ? PAIR_GWF_TO_SC_TYPE[candidate] : undefined;
  }

  if (parts.length === 6 && validTemporal && parts[4] === 'orient' && parts[5] === 'accessory') {
    if (constancy === '-') {
      return parts[2] === '-' ? { scType: ScType.MembershipArc.value } : undefined;
    }
    const candidate = `pair/${constancy}/${parts[2]}/${rawTemporal}/orient/accessory`;
    return Object.hasOwn(PAIR_GWF_TO_SC_TYPE, candidate) ? PAIR_GWF_TO_SC_TYPE[candidate] : undefined;
  }

  return undefined;
}

/** Formats an OSTIS 0.10 connector `ScType` as a legacy GWF type string, reporting 0.10-only downgrades. */
export function scTypeToGwfPairType(
  bits: number,
  legacyTemporalFuzzy = false,
): { readonly gwfType: string; readonly warning?: string } {
  const d = decomposeConnectorScType(bits);
  if (legacyTemporalFuzzy) {
    return { gwfType: d.constancy === 'var' ? 'arc/var/fuz/temp' : 'arc/const/fuz/temp' };
  }

  if (d.kind === 'common_edge') {
    if (d.constancy === 'const') return { gwfType: 'pair/const/synonym' };
    if (d.constancy === 'var') return { gwfType: 'pair/var/noorient' };
    return { gwfType: 'pair/noorient' };
  }

  if (d.kind === 'common_arc' || d.kind === 'arc') {
    if (d.constancy === 'const') return { gwfType: 'pair/const/orient' };
    if (d.constancy === 'var') return { gwfType: 'pair/var/orient' };
    return { gwfType: 'pair/orient' };
  }

  if (d.kind !== 'membership_arc') {
    return {
      gwfType: 'pair/orient',
      warning: `Connector scType 0x${bits.toString(16)} has no direct GWF representation; exported as "pair/orient"`,
    };
  }

  // Fuzzy membership arc
  if (d.positivity === 'fuz') {
    if (d.constancy === 'const') return { gwfType: 'arc/const/fuz' };
    if (d.constancy === 'var') return { gwfType: 'arc/var/fuz' };
    return {
      gwfType: 'arc/-/-',
      warning: `Partial fuzzy arc 0x${bits.toString(16)} exported to GWF as "arc/-/-"`,
    };
  }

  // Full GWF-compatible membership arc (const/var + pos/neg + perm/temp)
  if (d.constancy !== 'unspecified' && d.positivity !== 'unspecified' && d.permanency !== 'unspecified') {
    const tempSuffix = d.permanency === 'temp' ? '/temp' : '';
    const gwfType = `arc/${d.constancy}/${d.positivity}${tempSuffix}`;
    if (d.actuality !== 'unspecified') {
      return {
        gwfType,
        warning: `GWF 1.6/2.0 cannot preserve "${d.actuality}" actuality; exported as "${gwfType}"`,
      };
    }
    return { gwfType };
  }

  if (bits === ScType.MembershipArc.value) {
    return { gwfType: 'arc/-/-' };
  }

  return {
    gwfType: 'arc/-/-',
    warning: `Partial 0.10 arc 0x${bits.toString(16)} has no exact GWF type; exported as "arc/-/-"`,
  };
}

/** True when `bits` serializes as a GWF `<arc>` element (membership arc) rather than `<pair>`. */
export function isGwfArcScType(bits: number): boolean {
  return (bits & SC_TYPE_NODE_LINK) === 0 && ScType.from(bits).isMembershipArc();
}
