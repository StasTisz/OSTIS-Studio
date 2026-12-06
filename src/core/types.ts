/*
 * Pure OSTIS 0.10 type utilities, canonical creation palettes, and validators.
 * Legacy KBE GWF type tables live exclusively in `src/serialization/gwf/types.ts`.
 */

import {
  SC_TYPE_NODE,
  SC_TYPE_NODE_LINK,
  ScType,
  decomposeConnectorScType,
  decomposeNodeScType,
  isValidScTypeBits,
  type DecomposedConnectorScType,
  type DecomposedNodeScType,
  type ScNodeSemantic,
} from './scType.ts';

export * from './scType.ts';

/** Canonical OSTIS 0.10 node types exposed in creation palettes (excludes legacy `material`). */
export const CANONICAL_NODE_TYPES_010: readonly number[] = [
  ScType.Node.value,
  ScType.ConstNode.value,
  ScType.ConstNodeTuple.value,
  ScType.ConstNodeStructure.value,
  ScType.ConstNodeRole.value,
  ScType.ConstNodeNonRole.value,
  ScType.ConstNodeClass.value,
  ScType.ConstNodeSuperclass.value,
  ScType.VarNode.value,
  ScType.VarNodeTuple.value,
  ScType.VarNodeStructure.value,
  ScType.VarNodeRole.value,
  ScType.VarNodeNonRole.value,
  ScType.VarNodeClass.value,
  ScType.VarNodeSuperclass.value,
];

/** Canonical OSTIS 0.10 connector types exposed in creation palettes (excludes removed legacy `fuz/temp`). */
export const CANONICAL_PAIR_TYPES_010: readonly number[] = [
  ScType.ConstPermPosArc.value,
  ScType.VarPermPosArc.value,
  ScType.ConstPermNegArc.value,
  ScType.VarPermNegArc.value,
  ScType.ConstFuzArc.value,
  ScType.VarFuzArc.value,
  ScType.ConstTempPosArc.value,
  ScType.VarTempPosArc.value,
  ScType.ConstActualTempPosArc.value,
  ScType.VarActualTempPosArc.value,
  ScType.ConstInactualTempPosArc.value,
  ScType.VarInactualTempPosArc.value,
  ScType.ConstTempNegArc.value,
  ScType.VarTempNegArc.value,
  ScType.ConstActualTempNegArc.value,
  ScType.VarActualTempNegArc.value,
  ScType.ConstInactualTempNegArc.value,
  ScType.VarInactualTempNegArc.value,
  ScType.ConstCommonArc.value,
  ScType.VarCommonArc.value,
  ScType.ConstCommonEdge.value,
  ScType.VarCommonEdge.value,
  ScType.MembershipArc.value,
  ScType.CommonArc.value,
  ScType.CommonEdge.value,
];

const LINK_SUBTYPE_BIT = SC_TYPE_NODE_LINK & ~SC_TYPE_NODE;

export function isValidNodeScType(bits: number): boolean {
  return isValidScTypeBits(bits) && ScType.from(bits).isNode();
}

export function isValidPairScType(bits: number): boolean {
  return isValidScTypeBits(bits) && ScType.from(bits).isConnector();
}

export function isVarNodeScType(bits: number): boolean {
  return ScType.from(bits).isVar();
}

export function isNotDefineNodeScType(bits: number): boolean {
  return (bits & ~LINK_SUBTYPE_BIT) === SC_TYPE_NODE;
}

export function isMembershipArcScType(bits: number): boolean {
  return ScType.from(bits).isMembershipArc();
}

/** Canonical OSTIS 0.10 type of a semantic contour (`sc_node_structure`). */
export const CONTOUR_SC_TYPE = ScType.ConstNodeStructure.value;

/**
 * Synchronizes the `SC_TYPE_NODE_LINK` bit (`0x2`) with content presence.
 * In `sc-machine` 0.10, `sc-link` is only compatible with `general` or `class` (`sc_link_class`).
 * When `coerceIncompatible` is true (interactive editing), incompatible node subtypes fall back
 * to a plain link preserving constancy; when false (legacy GWF import), incompatible subtypes keep
 * their node type unchanged so legacy metadata is not silently discarded.
 */
export function syncNodeLinkBit(scType: number, hasContent: boolean, coerceIncompatible = false): number {
  if (!hasContent) {
    return scType & ~LINK_SUBTYPE_BIT;
  }
  const { semantic } = decomposeNodeScType(scType);
  if (semantic === 'general' || semantic === 'class') {
    return scType | SC_TYPE_NODE_LINK;
  }
  if (!coerceIncompatible) {
    return scType;
  }
  const t = ScType.from(scType);
  return t.isConst() ? ScType.ConstNodeLink.value : t.isVar() ? ScType.VarNodeLink.value : ScType.NodeLink.value;
}

export type { DecomposedConnectorScType, DecomposedNodeScType, ScNodeSemantic };
export { decomposeConnectorScType, decomposeNodeScType, ScType };
