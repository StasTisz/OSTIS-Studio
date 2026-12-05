import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CANONICAL_NODE_TYPES_010,
  CANONICAL_PAIR_TYPES_010,
  ScType,
  decomposeConnectorScType,
  decomposeNodeScType,
  isNotDefineNodeScType,
  isVarNodeScType,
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
