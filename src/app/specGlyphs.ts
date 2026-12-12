/*
 * Registry of SCg graphical glyphs embedded in the built-in OSTIS 0.10 specification
 * (`docs/ostis-0.10-spec.md`). Maps `glyphs/<id>.svg` placeholders to canonical `ScType`
 * bitmasks so the browser renders live canvas glyphs matching the editor theme while
 * GitHub renders the static SVG fallbacks.
 */

import { ScType } from '../core/types.ts';

/** Specification glyph descriptor mapping a Markdown placeholder ID to a live `ScgGlyph` preview. */
export interface SpecGlyphDef {
  readonly kind: 'node' | 'pair' | 'link';
  readonly scType: number;
  readonly label: string;
}

/** Lookup table from `glyphs/<id>.svg` IDs in `docs/ostis-0.10-spec.md` to OSTIS 0.10 `ScType` definitions. */
export const SPEC_GLYPH_MAP: Readonly<Record<string, SpecGlyphDef>> = {
  // Nodes and sc-links
  node_general: { kind: 'node', scType: ScType.ConstNode.value, label: 'ConstNode' },
  node_var: { kind: 'node', scType: ScType.VarNode.value, label: 'VarNode' },
  node_tuple: { kind: 'node', scType: ScType.ConstNodeTuple.value, label: 'ConstNodeTuple' },
  node_structure: { kind: 'node', scType: ScType.ConstNodeStructure.value, label: 'ConstNodeStructure' },
  node_role: { kind: 'node', scType: ScType.ConstNodeRole.value, label: 'ConstNodeRole' },
  node_non_role: { kind: 'node', scType: ScType.ConstNodeNonRole.value, label: 'ConstNodeNonRole' },
  node_class: { kind: 'node', scType: ScType.ConstNodeClass.value, label: 'ConstNodeClass' },
  node_superclass: { kind: 'node', scType: ScType.ConstNodeSuperclass.value, label: 'ConstNodeSuperclass' },
  link_card: { kind: 'link', scType: ScType.ConstNodeLink.value, label: 'ConstNodeLink' },
  link_class_card: { kind: 'link', scType: ScType.ConstNodeLinkClass.value, label: 'ConstNodeLinkClass' },

  // Connectors
  pair_const_perm_pos: { kind: 'pair', scType: ScType.ConstPermPosArc.value, label: '->' },
  pair_const_perm_neg: { kind: 'pair', scType: ScType.ConstPermNegArc.value, label: '-|>' },
  pair_const_perm_fuz: { kind: 'pair', scType: ScType.ConstFuzArc.value, label: '/>' },
  pair_var_perm_pos: { kind: 'pair', scType: ScType.VarPermPosArc.value, label: '_->' },
  pair_const_temp_pos: { kind: 'pair', scType: ScType.ConstTempPosArc.value, label: '..>' },
  pair_const_actual_pos: { kind: 'pair', scType: ScType.ConstActualTempPosArc.value, label: '~>' },
  pair_const_inactual_pos: { kind: 'pair', scType: ScType.ConstInactualTempPosArc.value, label: '%>' },
  pair_const_common_edge: { kind: 'pair', scType: ScType.ConstCommonEdge.value, label: '<=>' },
  pair_const_common_arc: { kind: 'pair', scType: ScType.ConstCommonArc.value, label: '=>' },
  pair_var_common_arc: { kind: 'pair', scType: ScType.VarCommonArc.value, label: '_=>' },
  pair_pos_unspecified: { kind: 'pair', scType: ScType.PermPosArc.value, label: '?->' },
  pair_membership_unspecified: { kind: 'pair', scType: ScType.MembershipArc.value, label: '?.?>' },
};
