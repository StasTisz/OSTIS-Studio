/*
 * Bit-for-bit contract tests against upstream `ts-sc-client@0.5.0` constants plus
 * exhaustive behavioral tests for `ScType.isExtendableTo`, `combine`, `merge`, and decomposers.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type * as TsScClientModule from 'ts-sc-client';
import {
  SC_TYPE_ACTUAL_ARC,
  SC_TYPE_ACTUAL_TEMP_ARC,
  SC_TYPE_ACTUALITY_MASK,
  SC_TYPE_ARC,
  SC_TYPE_ARC_MASK,
  SC_TYPE_COMMON_ARC,
  SC_TYPE_COMMON_ARC_MASK,
  SC_TYPE_COMMON_EDGE,
  SC_TYPE_COMMON_EDGE_MASK,
  SC_TYPE_CONNECTOR,
  SC_TYPE_CONNECTOR_MASK,
  SC_TYPE_CONST,
  SC_TYPE_CONSTANCY_MASK,
  SC_TYPE_ELEMENT_MASK,
  SC_TYPE_FUZ_ARC,
  SC_TYPE_INACTUAL_ARC,
  SC_TYPE_INACTUAL_TEMP_ARC,
  SC_TYPE_MEMBERSHIP_ARC,
  SC_TYPE_MEMBERSHIP_ARC_MASK,
  SC_TYPE_NEG_ARC,
  SC_TYPE_NODE,
  SC_TYPE_NODE_CLASS,
  SC_TYPE_NODE_LINK,
  SC_TYPE_NODE_LINK_CLASS,
  SC_TYPE_NODE_LINK_MASK,
  SC_TYPE_NODE_MASK,
  SC_TYPE_NODE_MATERIAL,
  SC_TYPE_NODE_NON_ROLE,
  SC_TYPE_NODE_ROLE,
  SC_TYPE_NODE_STRUCTURE,
  SC_TYPE_NODE_SUPERCLASS,
  SC_TYPE_NODE_TUPLE,
  SC_TYPE_PERM_ARC,
  SC_TYPE_PERMANENCY_MASK,
  SC_TYPE_POS_ARC,
  SC_TYPE_POSITIVITY_MASK,
  SC_TYPE_TEMP_ARC,
  SC_TYPE_UNKNOWN,
  SC_TYPE_VAR,
  ScType,
  decomposeConnectorScType,
  decomposeNodeScType,
  isValidScTypeBits,
} from '../src/core/scType.ts';

const require = createRequire(import.meta.url);
const upstream = require('ts-sc-client') as typeof TsScClientModule;
const UpstreamScType = upstream.ScType;

const CANONICAL_SINGLETON_NAMES = [
  'Unknown',
  'Node',
  'Connector',
  'CommonEdge',
  'Arc',
  'CommonArc',
  'MembershipArc',
  'Const',
  'Var',
  'ConstNode',
  'VarNode',
  'ConstConnector',
  'VarConnector',
  'ConstCommonEdge',
  'VarCommonEdge',
  'ConstArc',
  'VarArc',
  'ConstCommonArc',
  'VarCommonArc',
  'ConstMembershipArc',
  'VarMembershipArc',
  'PermArc',
  'TempArc',
  'ConstPermArc',
  'VarPermArc',
  'ConstTempArc',
  'VarTempArc',
  'ActualTempArc',
  'InactualTempArc',
  'ConstActualTempArc',
  'VarActualTempArc',
  'ConstInactualTempArc',
  'VarInactualTempArc',
  'PosArc',
  'NegArc',
  'ConstPosArc',
  'VarPosArc',
  'PermPosArc',
  'TempPosArc',
  'ActualTempPosArc',
  'InactualTempPosArc',
  'ConstPermPosArc',
  'ConstTempPosArc',
  'ConstActualTempPosArc',
  'ConstInactualTempPosArc',
  'VarPermPosArc',
  'VarTempPosArc',
  'VarActualTempPosArc',
  'VarInactualTempPosArc',
  'ConstNegArc',
  'VarNegArc',
  'PermNegArc',
  'TempNegArc',
  'ActualTempNegArc',
  'InactualTempNegArc',
  'ConstPermNegArc',
  'ConstTempNegArc',
  'ConstActualTempNegArc',
  'ConstInactualTempNegArc',
  'VarPermNegArc',
  'VarTempNegArc',
  'VarActualTempNegArc',
  'VarInactualTempNegArc',
  'FuzArc',
  'ConstFuzArc',
  'VarFuzArc',
  'NodeLink',
  'NodeLinkClass',
  'NodeTuple',
  'NodeStructure',
  'NodeRole',
  'NodeNonRole',
  'NodeClass',
  'NodeSuperclass',
  'NodeMaterial',
  'ConstNodeLink',
  'ConstNodeLinkClass',
  'ConstNodeTuple',
  'ConstNodeStructure',
  'ConstNodeRole',
  'ConstNodeNonRole',
  'ConstNodeClass',
  'ConstNodeSuperclass',
  'ConstNodeMaterial',
  'VarNodeLink',
  'VarNodeLinkClass',
  'VarNodeTuple',
  'VarNodeStructure',
  'VarNodeRole',
  'VarNodeNonRole',
  'VarNodeClass',
  'VarNodeSuperclass',
  'VarNodeMaterial',
] as const;

test('all SC_TYPE_* bit constants and masks match ts-sc-client 0.5.0 bit-for-bit', () => {
  const pairs: readonly [string, number, number][] = [
    ['sc_type_unknown', SC_TYPE_UNKNOWN, upstream.sc_type_unknown],
    ['sc_type_node', SC_TYPE_NODE, upstream.sc_type_node],
    ['sc_type_connector', SC_TYPE_CONNECTOR, upstream.sc_type_connector],
    ['sc_type_common_edge', SC_TYPE_COMMON_EDGE, upstream.sc_type_common_edge],
    ['sc_type_arc', SC_TYPE_ARC, upstream.sc_type_arc],
    ['sc_type_common_arc', SC_TYPE_COMMON_ARC, upstream.sc_type_common_arc],
    ['sc_type_membership_arc', SC_TYPE_MEMBERSHIP_ARC, upstream.sc_type_membership_arc],
    ['sc_type_const', SC_TYPE_CONST, upstream.sc_type_const],
    ['sc_type_var', SC_TYPE_VAR, upstream.sc_type_var],
    ['sc_type_actual_arc', SC_TYPE_ACTUAL_ARC, upstream.sc_type_actual_arc],
    ['sc_type_inactual_arc', SC_TYPE_INACTUAL_ARC, upstream.sc_type_inactual_arc],
    ['sc_type_temp_arc', SC_TYPE_TEMP_ARC, upstream.sc_type_temp_arc],
    ['sc_type_perm_arc', SC_TYPE_PERM_ARC, upstream.sc_type_perm_arc],
    ['sc_type_pos_arc', SC_TYPE_POS_ARC, upstream.sc_type_pos_arc],
    ['sc_type_neg_arc', SC_TYPE_NEG_ARC, upstream.sc_type_neg_arc],
    ['sc_type_fuz_arc', SC_TYPE_FUZ_ARC, upstream.sc_type_fuz_arc],
    ['sc_type_node_link', SC_TYPE_NODE_LINK, upstream.sc_type_node_link],
    ['sc_type_node_tuple', SC_TYPE_NODE_TUPLE, upstream.sc_type_node_tuple],
    ['sc_type_node_structure', SC_TYPE_NODE_STRUCTURE, upstream.sc_type_node_structure],
    ['sc_type_node_role', SC_TYPE_NODE_ROLE, upstream.sc_type_node_role],
    ['sc_type_node_non_role', SC_TYPE_NODE_NON_ROLE, upstream.sc_type_node_non_role],
    ['sc_type_node_class', SC_TYPE_NODE_CLASS, upstream.sc_type_node_class],
    ['sc_type_node_superclass', SC_TYPE_NODE_SUPERCLASS, upstream.sc_type_node_superclass],
    ['sc_type_node_material', SC_TYPE_NODE_MATERIAL, upstream.sc_type_node_material],
    ['sc_type_element_mask', SC_TYPE_ELEMENT_MASK, upstream.sc_type_element_mask],
    ['sc_type_connector_mask', SC_TYPE_CONNECTOR_MASK, upstream.sc_type_connector_mask],
    ['sc_type_arc_mask', SC_TYPE_ARC_MASK, upstream.sc_type_arc_mask],
    ['sc_type_constancy_mask', SC_TYPE_CONSTANCY_MASK, upstream.sc_type_constancy_mask],
    ['sc_type_actuality_mask', SC_TYPE_ACTUALITY_MASK, upstream.sc_type_actuality_mask],
    ['sc_type_permanency_mask', SC_TYPE_PERMANENCY_MASK, upstream.sc_type_permanency_mask],
    ['sc_type_positivity_mask', SC_TYPE_POSITIVITY_MASK, upstream.sc_type_positivity_mask],
    ['sc_type_membership_arc_mask', SC_TYPE_MEMBERSHIP_ARC_MASK, upstream.sc_type_membership_arc_mask],
    ['sc_type_common_arc_mask', SC_TYPE_COMMON_ARC_MASK, upstream.sc_type_common_arc_mask],
    ['sc_type_common_edge_mask', SC_TYPE_COMMON_EDGE_MASK, upstream.sc_type_common_edge_mask],
    ['sc_type_node_mask', SC_TYPE_NODE_MASK, upstream.sc_type_node_mask],
    ['sc_type_node_link_mask', SC_TYPE_NODE_LINK_MASK, upstream.sc_type_node_link_mask],
  ];

  for (const [name, ours, theirs] of pairs) {
    assert.equal(ours, theirs, `${name}: expected 0x${theirs.toString(16)}, got 0x${ours.toString(16)}`);
  }

  assert.equal(SC_TYPE_ACTUAL_TEMP_ARC, UpstreamScType.ActualTempArc.value);
  assert.equal(SC_TYPE_INACTUAL_TEMP_ARC, UpstreamScType.InactualTempArc.value);
  assert.equal(SC_TYPE_NODE_LINK_CLASS, UpstreamScType.NodeLinkClass.value);
});

test('all 93 canonical ScType singletons match ts-sc-client 0.5.0 and pass bit validation', () => {
  assert.equal(CANONICAL_SINGLETON_NAMES.length, 93);
  for (const name of CANONICAL_SINGLETON_NAMES) {
    const ours = ScType[name];
    const theirs = UpstreamScType[name];
    assert.equal(
      ours.value,
      theirs.value,
      `ScType.${name}: expected 0x${theirs.value.toString(16)}, got 0x${ours.value.toString(16)}`,
    );
    if (name === 'Unknown') {
      assert.equal(ours.isUnknown(), true);
      assert.equal(ours.isValid(), false);
    } else {
      assert.equal(ours.isValid(), true, `ScType.${name} should be valid`);
    }
  }
});

test('isExtendableTo faithfully implements sc-machine C semantics (and fixes upstream TS bugs)', () => {
  // Valid node & link extensions
  assert.equal(ScType.Unknown.isExtendableTo(ScType.ConstNodeClass), true);
  assert.equal(ScType.Node.isExtendableTo(ScType.ConstNode), true);
  assert.equal(ScType.ConstNode.isExtendableTo(ScType.ConstNodeClass), true);
  assert.equal(ScType.NodeLink.isExtendableTo(ScType.ConstNodeLink), true);
  assert.equal(ScType.ConstNodeLink.isExtendableTo(ScType.ConstNodeLinkClass), true);

  // Cases specifically broken in ts-sc-client@0.5.0 ScType.ts
  assert.equal(ScType.Connector.isExtendableTo(ScType.ConstCommonArc), true);
  assert.equal(ScType.Arc.isExtendableTo(ScType.ConstCommonArc), true);
  assert.equal(ScType.MembershipArc.isExtendableTo(ScType.ConstPermPosArc), true);
  assert.equal(ScType.TempArc.isExtendableTo(ScType.ConstActualTempPosArc), true);
  assert.equal(ScType.ActualTempArc.isExtendableTo(ScType.VarActualTempNegArc), true);
  assert.equal(ScType.ConstNodeClass.isExtendableTo(ScType.ConstNodeRole), false);

  // Valid partial connector extensions
  assert.equal(ScType.Connector.isExtendableTo(ScType.VarCommonEdge), true);
  assert.equal(ScType.PosArc.isExtendableTo(ScType.PermPosArc), true);
  assert.equal(ScType.PermPosArc.isExtendableTo(ScType.ConstPermPosArc), true);
  assert.equal(ScType.MembershipArc.isExtendableTo(ScType.ConstFuzArc), true);

  // Rejections (conflicting axes, downgrades, or disallowed node-link combinations)
  assert.equal(ScType.Node.isExtendableTo(ScType.Unknown), false);
  assert.equal(ScType.Node.isExtendableTo(ScType.Connector), false);
  assert.equal(ScType.ConstNode.isExtendableTo(ScType.VarNode), false);
  assert.equal(ScType.ConstNodeClass.isExtendableTo(ScType.ConstNode), false);
  assert.equal(ScType.ConstNodeLink.isExtendableTo(ScType.ConstNodeRole), false);
  assert.equal(ScType.ConstNodeLink.isExtendableTo(new ScType(SC_TYPE_NODE_LINK | SC_TYPE_NODE_ROLE)), false);
  assert.equal(ScType.CommonEdge.isExtendableTo(ScType.ConstCommonArc), false);
  assert.equal(ScType.CommonArc.isExtendableTo(ScType.ConstMembershipArc), false);
  assert.equal(ScType.PermPosArc.isExtendableTo(ScType.ConstTempPosArc), false);
  assert.equal(ScType.ActualTempPosArc.isExtendableTo(ScType.ConstInactualTempPosArc), false);
  assert.equal(ScType.PosArc.isExtendableTo(ScType.ConstNegArc), false);
  assert.equal(ScType.PosArc.isExtendableTo(ScType.ConstFuzArc), false);
  assert.equal(ScType.TempArc.isExtendableTo(ScType.ConstFuzArc), false);
  assert.equal(ScType.PermArc.isExtendableTo(ScType.ConstFuzArc), false);
  assert.equal(isValidScTypeBits(SC_TYPE_CONST | SC_TYPE_VAR), false);
  assert.equal(isValidScTypeBits(SC_TYPE_FUZ_ARC | SC_TYPE_TEMP_ARC), false);
});

test('combine, merge, constancy helpers, and decomposers work accurately', () => {
  assert.equal(ScType.Node.combine(ScType.ConstNodeClass)?.value, ScType.ConstNodeClass.value);
  assert.equal(ScType.NodeLink.combine(ScType.ConstNodeLinkClass)?.value, ScType.ConstNodeLinkClass.value);
  assert.equal(ScType.NodeLink.combine(ScType.ConstNodeClass), null);
  assert.equal(ScType.ConstNodeClass.combine(ScType.ConstNodeRole), null);
  assert.equal(ScType.TempPosArc.combine(ScType.ConstActualTempArc)?.value, ScType.ConstActualTempPosArc.value);
  assert.equal(ScType.PermPosArc.combine(ScType.TempPosArc), null);

  assert.equal(ScType.MembershipArc.merge(ScType.ConstInactualTempNegArc).value, ScType.ConstInactualTempNegArc.value);
  assert.throws(
    () => ScType.ConstPermPosArc.merge(ScType.ConstTempPosArc),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes(
        `ScType 0x${ScType.ConstPermPosArc.value.toString(16)} cannot be extended to 0x${ScType.ConstTempPosArc.value.toString(16)}`,
      ),
  );

  assert.equal(ScType.VarNodeClass.asConst().value, ScType.ConstNodeClass.value);
  assert.equal(ScType.ConstNodeClass.asVar().value, ScType.VarNodeClass.value);
  assert.equal(ScType.Node.changeConst(false).value, ScType.VarNode.value);

  assert.deepEqual(decomposeNodeScType(ScType.ConstNodeLinkClass.value), {
    constancy: 'const',
    semantic: 'class',
    isLink: true,
  });
  assert.deepEqual(decomposeNodeScType(ScType.Node.value), {
    constancy: 'unspecified',
    semantic: 'general',
    isLink: false,
  });
  assert.deepEqual(decomposeConnectorScType(ScType.VarInactualTempNegArc.value), {
    kind: 'membership_arc',
    constancy: 'var',
    positivity: 'neg',
    permanency: 'temp',
    actuality: 'inactual',
  });
  assert.deepEqual(decomposeConnectorScType(ScType.ConstCommonEdge.value), {
    kind: 'common_edge',
    constancy: 'const',
    positivity: 'unspecified',
    permanency: 'unspecified',
    actuality: 'unspecified',
  });
});

test('ScType constructor sanitizes floats and non-finite inputs and ScType.from reuses instances', () => {
  assert.equal(new ScType().value, SC_TYPE_UNKNOWN);
  assert.equal(new ScType(1.9).value, SC_TYPE_NODE);
  assert.equal(new ScType(1.9).isValid(), true);
  assert.equal(new ScType(Number.NaN).value, SC_TYPE_UNKNOWN);
  assert.equal(new ScType(Number.NaN).isUnknown(), true);
  assert.equal(new ScType(Number.POSITIVE_INFINITY).value, SC_TYPE_UNKNOWN);
  assert.equal(new ScType(Number.NEGATIVE_INFINITY).value, SC_TYPE_UNKNOWN);
  assert.equal(new ScType(ScType.ConstNodeClass).value, ScType.ConstNodeClass.value);
  assert.equal(ScType.from(ScType.VarNode), ScType.VarNode);
});

test('isValidScTypeBits rejects out-of-range, non-integer, and conflicting bit combinations', () => {
  const invalidMasks: readonly [string, number][] = [
    ['zero / unknown', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['float', 1.5],
    ['overflow > 16 bits', 0x10001],
    ['node | connector', SC_TYPE_NODE | SC_TYPE_CONNECTOR],
    ['common_edge | arc', SC_TYPE_COMMON_EDGE | SC_TYPE_ARC],
    ['common_arc | membership_arc', SC_TYPE_COMMON_ARC | SC_TYPE_MEMBERSHIP_ARC],
    ['const | var', SC_TYPE_CONST | SC_TYPE_VAR],
    ['node_link | node_tuple', SC_TYPE_NODE_LINK | SC_TYPE_NODE_TUPLE],
    ['node_link | node_role', SC_TYPE_NODE_LINK | SC_TYPE_NODE_ROLE],
    ['node_link | node_structure', SC_TYPE_NODE_LINK | SC_TYPE_NODE_STRUCTURE],
    ['node_class | node_role', SC_TYPE_NODE_CLASS | SC_TYPE_NODE_ROLE],
    ['pos | neg', SC_TYPE_POS_ARC | SC_TYPE_NEG_ARC],
    ['perm | temp', SC_TYPE_PERM_ARC | SC_TYPE_TEMP_ARC],
    ['actual | inactual', SC_TYPE_ACTUAL_ARC | SC_TYPE_INACTUAL_ARC],
    ['fuz | perm', SC_TYPE_FUZ_ARC | SC_TYPE_PERM_ARC],
    ['fuz | temp', SC_TYPE_FUZ_ARC | SC_TYPE_TEMP_ARC],
    ['fuz | pos', SC_TYPE_FUZ_ARC | SC_TYPE_POS_ARC],
    ['fuz | actual', SC_TYPE_FUZ_ARC | SC_TYPE_ACTUAL_ARC],
    ['common_edge | pos_arc', SC_TYPE_COMMON_EDGE | SC_TYPE_POS_ARC],
    ['node | pos_arc', SC_TYPE_NODE | SC_TYPE_POS_ARC],
  ];
  for (const [label, mask] of invalidMasks) {
    assert.equal(isValidScTypeBits(mask), false, `expected invalid mask for ${label} (${String(mask)})`);
  }
});

test('93x93 ScType lattice satisfies reflexivity, antisymmetry, commutativity, and combine validity', () => {
  const all = CANONICAL_SINGLETON_NAMES.map((name) => ScType[name]);
  assert.equal(all.length, 93);

  assert.equal(ScType.Unknown.isExtendableTo(ScType.Unknown), false);
  for (const a of all) {
    if (!a.isUnknown()) {
      assert.equal(a.isExtendableTo(a), true, `reflexivity failed for 0x${a.value.toString(16)}`);
    }
    for (const b of all) {
      // Antisymmetry on valid types
      if (!a.isUnknown() && !b.isUnknown() && a.isExtendableTo(b) && b.isExtendableTo(a)) {
        assert.equal(a.value, b.value);
      }
      // Commutativity and validity of combine()
      const ab = a.combine(b);
      const ba = b.combine(a);
      assert.equal(
        ab?.value ?? null,
        ba?.value ?? null,
        `combine commutativity failed for 0x${a.value.toString(16)} and 0x${b.value.toString(16)}`,
      );
      if (ab !== null && !(a.isUnknown() && b.isUnknown())) {
        assert.equal(ab.isValid(), true, `combine produced invalid bits 0x${ab.value.toString(16)}`);
        assert.equal(a.isExtendableTo(ab), true);
        assert.equal(b.isExtendableTo(ab), true);
      }
    }
  }
});
