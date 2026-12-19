import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CANONICAL_NODE_TYPES_010,
  CANONICAL_PAIR_TYPES_010,
  SC_TYPE_CONST,
  SC_TYPE_NODE,
  SC_TYPE_NODE_CLASS,
  SC_TYPE_NODE_LINK,
  SC_TYPE_NODE_ROLE,
  SC_TYPE_VAR,
  ScType,
  decomposeConnectorScType,
  decomposeNodeScType,
  isMembershipArcScType,
  isNotDefineNodeScType,
  isValidNodeScType,
  isValidPairScType,
  isVarNodeScType,
  syncNodeLinkBit,
} from '../src/core/types.ts';
import {
  gwfNodeTypeToScType,
  gwfPairTypeToScType,
  isGwfArcScType,
  scTypeToGwfNodeType,
  scTypeToGwfPairType,
} from '../src/serialization/gwf/types.ts';

const ALL_GWF_NODE_TYPES: readonly number[] = [
  ...CANONICAL_NODE_TYPES_010,
  ScType.ConstNodeMaterial.value,
  ScType.VarNodeMaterial.value,
];

const ALL_GWF_PAIR_TYPES: readonly number[] = CANONICAL_PAIR_TYPES_010.filter(
  (scType) => decomposeConnectorScType(scType).actuality === 'unspecified',
);

test('every GWF node scType round-trips through the spelling KBE writes', () => {
  assert.equal(ALL_GWF_NODE_TYPES.length, 17);
  for (const scType of ALL_GWF_NODE_TYPES) {
    const gwf = scTypeToGwfNodeType(scType);
    assert.equal(gwfNodeTypeToScType(gwf.gwfType)?.scType, scType);
  }
});

test('every GWF pair scType round-trips through the spelling KBE writes', () => {
  assert.equal(ALL_GWF_PAIR_TYPES.length, 17);
  for (const scType of ALL_GWF_PAIR_TYPES) {
    const gwf = scTypeToGwfPairType(scType);
    assert.equal(gwfPairTypeToScType(gwf.gwfType)?.scType, scType);
  }
});

test('legacy GWF spellings collapse onto canonical ScType 0.10 bitmasks', () => {
  assert.equal(gwfNodeTypeToScType('node/const/atom')?.scType, ScType.ConstNodeClass.value);
  assert.equal(gwfNodeTypeToScType('node/const/symmetry')?.scType, ScType.ConstNodeTuple.value);
  assert.equal(gwfNodeTypeToScType('node/const/asymmetry')?.scType, ScType.ConstNodeTuple.value);
  assert.equal(gwfNodeTypeToScType('node/var/not_define')?.scType, ScType.VarNode.value);
  assert.equal(gwfNodeTypeToScType('node/meta/predmet')?.scType, ScType.VarNodeSuperclass.value);
  assert.equal(gwfNodeTypeToScType('node/meta/not_define')?.scType, ScType.Node.value);
  assert.equal(scTypeToGwfNodeType(ScType.ConstNodeSuperclass.value).gwfType, 'node/const/predmet');
  assert.equal(scTypeToGwfNodeType(ScType.ConstNodeRole.value).gwfType, 'node/const/attribute');

  assert.equal(gwfPairTypeToScType('arc/meta/neg/temp')?.scType, ScType.VarTempNegArc.value);
  assert.equal(gwfPairTypeToScType('pair/meta/orient')?.scType, ScType.VarCommonArc.value);
  assert.equal(gwfPairTypeToScType('pair/const/synonym')?.scType, ScType.ConstCommonEdge.value);
  assert.equal(scTypeToGwfPairType(ScType.ConstCommonEdge.value).gwfType, 'pair/const/synonym');
  assert.equal(scTypeToGwfPairType(ScType.MembershipArc.value).gwfType, 'arc/-/-');
});

test('a GWF type KBE does not know is reported, not guessed', () => {
  assert.equal(gwfNodeTypeToScType('node/const/wat'), undefined);
  assert.equal(gwfNodeTypeToScType('node/meta/material'), undefined, 'missing from the KBE map as well');
  assert.equal(gwfNodeTypeToScType('toString'), undefined, 'prototype members are not types');
  assert.equal(gwfPairTypeToScType('arc/const/pos/perm'), undefined);
  assert.equal(gwfPairTypeToScType('pair/const/noorient'), undefined);
});

test('arcs and edges are told apart by ScType membership bit', () => {
  assert.equal(isGwfArcScType(ScType.ConstPermPosArc.value), true);
  assert.equal(isGwfArcScType(ScType.VarFuzArc.value), true);
  assert.equal(isGwfArcScType(ScType.MembershipArc.value), true);
  for (const scType of [
    ScType.ConstCommonArc.value,
    ScType.VarCommonEdge.value,
    ScType.CommonArc.value,
    ScType.CommonEdge.value,
  ]) {
    assert.equal(isGwfArcScType(scType), false, `0x${scType.toString(16)}`);
  }
});

test('modern GWF 2.0 node and pair spellings (perm/super_group/membership) are accepted', () => {
  assert.equal(gwfNodeTypeToScType('node/const/perm/general')?.scType, ScType.ConstNode.value);
  assert.equal(gwfNodeTypeToScType('node/const/perm/group')?.scType, ScType.ConstNodeClass.value);
  assert.equal(gwfNodeTypeToScType('node/const/perm/relation')?.scType, ScType.ConstNodeNonRole.value);
  assert.equal(gwfNodeTypeToScType('node/const/perm/role')?.scType, ScType.ConstNodeRole.value);
  assert.equal(gwfNodeTypeToScType('node/const/perm/super_group')?.scType, ScType.ConstNodeSuperclass.value);
  assert.equal(gwfNodeTypeToScType('node/const/perm/tuple')?.scType, ScType.ConstNodeTuple.value);
  assert.equal(gwfNodeTypeToScType('node/var/perm/group')?.scType, ScType.VarNodeClass.value);

  assert.equal(gwfPairTypeToScType('pair/const/-/perm/orient')?.scType, ScType.ConstCommonArc.value);
  assert.equal(gwfPairTypeToScType('pair/var/-/perm/noorient')?.scType, ScType.VarCommonEdge.value);
  assert.equal(gwfPairTypeToScType('pair/const/pos/perm/orient/membership')?.scType, ScType.ConstPermPosArc.value);
  assert.equal(gwfPairTypeToScType('pair/var/neg/temp/orient/membership')?.scType, ScType.VarTempNegArc.value);
});

test('decomposeNodeScType and decomposeConnectorScType agree with isGwfArcScType and canonical 0.10 lists', () => {
  assert.deepEqual(decomposeNodeScType(ScType.ConstNode.value), {
    constancy: 'const',
    semantic: 'general',
    isLink: false,
  });
  assert.deepEqual(decomposeNodeScType(ScType.VarNodeClass.value), {
    constancy: 'var',
    semantic: 'class',
    isLink: false,
  });
  assert.deepEqual(decomposeNodeScType(ScType.Node.value), {
    constancy: 'unspecified',
    semantic: 'general',
    isLink: false,
  });

  assert.equal(CANONICAL_NODE_TYPES_010.length, 15);
  assert.equal(CANONICAL_PAIR_TYPES_010.length, 25);

  for (const scType of ALL_GWF_NODE_TYPES) {
    assert.equal(isVarNodeScType(scType), ScType.from(scType).isVar());
    assert.equal(isNotDefineNodeScType(scType), scType === ScType.Node.value);
  }

  assert.deepEqual(decomposeConnectorScType(ScType.VarTempNegArc.value), {
    kind: 'membership_arc',
    constancy: 'var',
    positivity: 'neg',
    permanency: 'temp',
    actuality: 'unspecified',
  });
  assert.deepEqual(decomposeConnectorScType(ScType.ConstCommonEdge.value), {
    kind: 'common_edge',
    constancy: 'const',
    positivity: 'unspecified',
    permanency: 'unspecified',
    actuality: 'unspecified',
  });
  for (const scType of CANONICAL_PAIR_TYPES_010) {
    assert.equal(decomposeConnectorScType(scType).kind === 'membership_arc', isGwfArcScType(scType));
  }
});

test('syncNodeLinkBit handles both coerceIncompatible=false (GWF import) and coerceIncompatible=true (interactive)', () => {
  // Removing content clears only the link subtype bit while preserving node constancy & class
  assert.equal(syncNodeLinkBit(ScType.ConstNodeLink.value, false), ScType.ConstNode.value);
  assert.equal(syncNodeLinkBit(ScType.VarNodeLink.value, false), ScType.VarNode.value);
  assert.equal(syncNodeLinkBit(ScType.NodeLink.value, false), ScType.Node.value);
  assert.equal(syncNodeLinkBit(ScType.ConstNodeLinkClass.value, false), ScType.ConstNodeClass.value);
  assert.equal(syncNodeLinkBit(ScType.VarNodeLinkClass.value, false), ScType.VarNodeClass.value);
  assert.equal(syncNodeLinkBit(ScType.ConstNodeRole.value, false), ScType.ConstNodeRole.value);

  // Adding content to compatible subtypes (general / class) sets SC_TYPE_NODE_LINK regardless of coerceIncompatible
  for (const coerce of [false, true]) {
    assert.equal(syncNodeLinkBit(ScType.ConstNode.value, true, coerce), ScType.ConstNodeLink.value);
    assert.equal(syncNodeLinkBit(ScType.VarNode.value, true, coerce), ScType.VarNodeLink.value);
    assert.equal(syncNodeLinkBit(ScType.Node.value, true, coerce), ScType.NodeLink.value);
    assert.equal(syncNodeLinkBit(ScType.ConstNodeClass.value, true, coerce), ScType.ConstNodeLinkClass.value);
    assert.equal(syncNodeLinkBit(ScType.VarNodeClass.value, true, coerce), ScType.VarNodeLinkClass.value);
    assert.equal(syncNodeLinkBit(ScType.NodeClass.value, true, coerce), ScType.NodeLinkClass.value);
  }

  // Incompatible subtypes with coerceIncompatible=false preserve original node type untouched
  const incompatibleConst = [
    ScType.ConstNodeTuple.value,
    ScType.ConstNodeStructure.value,
    ScType.ConstNodeRole.value,
    ScType.ConstNodeNonRole.value,
    ScType.ConstNodeSuperclass.value,
    ScType.ConstNodeMaterial.value,
  ];
  for (const bits of incompatibleConst) {
    assert.equal(syncNodeLinkBit(bits, true, false), bits);
    assert.equal(syncNodeLinkBit(bits, true, true), ScType.ConstNodeLink.value);
  }
  const incompatibleVar = [
    ScType.VarNodeTuple.value,
    ScType.VarNodeStructure.value,
    ScType.VarNodeRole.value,
    ScType.VarNodeNonRole.value,
    ScType.VarNodeSuperclass.value,
    ScType.VarNodeMaterial.value,
  ];
  for (const bits of incompatibleVar) {
    assert.equal(syncNodeLinkBit(bits, true, false), bits);
    assert.equal(syncNodeLinkBit(bits, true, true), ScType.VarNodeLink.value);
  }
  assert.equal(syncNodeLinkBit(ScType.NodeRole.value, true, false), ScType.NodeRole.value);
  assert.equal(syncNodeLinkBit(ScType.NodeRole.value, true, true), ScType.NodeLink.value);
});

test('isValidNodeScType, isValidPairScType, and isMembershipArcScType validate positive and negative bitmasks', () => {
  for (const nodeType of [...ALL_GWF_NODE_TYPES, ScType.ConstNodeLink.value, ScType.VarNodeLinkClass.value]) {
    assert.equal(isValidNodeScType(nodeType), true, `expected valid node 0x${nodeType.toString(16)}`);
    assert.equal(isValidPairScType(nodeType), false, `node must not be valid pair 0x${nodeType.toString(16)}`);
    assert.equal(isMembershipArcScType(nodeType), false);
  }

  for (const pairType of CANONICAL_PAIR_TYPES_010) {
    assert.equal(isValidPairScType(pairType), true, `expected valid pair 0x${pairType.toString(16)}`);
    assert.equal(isValidNodeScType(pairType), false, `pair must not be valid node 0x${pairType.toString(16)}`);
    const expectedMembership = decomposeConnectorScType(pairType).kind === 'membership_arc';
    assert.equal(isMembershipArcScType(pairType), expectedMembership);
  }

  // Negative / corrupt bitmasks
  for (const bad of [
    ScType.Unknown.value,
    -1,
    Number.NaN,
    0x10001,
    SC_TYPE_NODE | SC_TYPE_CONST | SC_TYPE_VAR,
    SC_TYPE_NODE_LINK | SC_TYPE_NODE_ROLE,
    SC_TYPE_NODE_CLASS | SC_TYPE_NODE_ROLE,
  ]) {
    assert.equal(isValidNodeScType(bad), false, `corrupt mask must fail isValidNodeScType: ${String(bad)}`);
    assert.equal(isValidPairScType(bad), false, `corrupt mask must fail isValidPairScType: ${String(bad)}`);
  }
});

test('0.10 to GWF downgrade warnings report actuality loss, partial arcs, and constancy-unspecified subtypes', () => {
  const actualPos = scTypeToGwfPairType(ScType.ConstActualTempPosArc.value);
  assert.equal(actualPos.gwfType, 'arc/const/pos/temp');
  assert.match(actualPos.warning ?? '', /"actual" actuality/);

  const inactualNeg = scTypeToGwfPairType(ScType.VarInactualTempNegArc.value);
  assert.equal(inactualNeg.gwfType, 'arc/var/neg/temp');
  assert.match(inactualNeg.warning ?? '', /"inactual" actuality/);

  const partialFuz = scTypeToGwfPairType(ScType.FuzArc.value);
  assert.equal(partialFuz.gwfType, 'arc/-/-');
  assert.match(partialFuz.warning ?? '', /Partial fuzzy arc/);

  const partialPos = scTypeToGwfPairType(ScType.ConstPosArc.value);
  assert.equal(partialPos.gwfType, 'arc/-/-');
  assert.match(partialPos.warning ?? '', /Partial 0\.10 arc/);

  const genericConn = scTypeToGwfPairType(ScType.Connector.value);
  assert.equal(genericConn.gwfType, 'pair/orient');
  assert.match(genericConn.warning ?? '', /no direct GWF representation/);

  // Node with semantic subtype but unspecified constancy warns on downgrade to node/-/not_define
  const unspecifiedClass = scTypeToGwfNodeType(ScType.NodeClass.value);
  assert.equal(unspecifiedClass.gwfType, 'node/-/not_define');
  assert.match(unspecifiedClass.warning ?? '', /unspecified constancy/);

  const unspecifiedLinkClass = scTypeToGwfNodeType(ScType.NodeLinkClass.value);
  assert.equal(unspecifiedLinkClass.gwfType, 'node/-/not_define');
  assert.match(unspecifiedLinkClass.warning ?? '', /unspecified constancy/);

  // ConstNodeLinkClass drops link bit in type string (content element preserves link status in GWF)
  const constLinkClass = scTypeToGwfNodeType(ScType.ConstNodeLinkClass.value);
  assert.equal(constLinkClass.gwfType, 'node/const/group');
  assert.equal(constLinkClass.warning, undefined);
});
