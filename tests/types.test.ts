import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allNodeTypeAliases,
  allPairTypeAliases,
  isArcAlias,
  isNotDefineNodeAlias,
  isVarNodeAlias,
  nodeAliasFromGwf,
  nodeAliasToGwf,
  pairAliasFromGwf,
  pairAliasToGwf,
  parseNodeAlias,
  parsePairAlias,
} from '../src/core/types.ts';

test('every node alias round-trips through the spelling KBE writes', () => {
  const aliases = allNodeTypeAliases();
  assert.equal(aliases.length, 17);
  for (const alias of aliases) assert.equal(nodeAliasFromGwf(nodeAliasToGwf(alias)), alias);
});

test('every pair alias round-trips through the spelling KBE writes', () => {
  const aliases = allPairTypeAliases();
  assert.equal(aliases.length, 19);
  for (const alias of aliases) assert.equal(pairAliasFromGwf(pairAliasToGwf(alias)), alias);
});

test('legacy spellings collapse onto the same aliases KBE maps them to', () => {
  assert.equal(nodeAliasFromGwf('node/const/atom'), 'node/const/group');
  assert.equal(nodeAliasFromGwf('node/const/symmetry'), 'node/const/tuple');
  assert.equal(nodeAliasFromGwf('node/const/asymmetry'), 'node/const/tuple');
  assert.equal(nodeAliasFromGwf('node/var/not_define'), 'node/var/general');
  assert.equal(nodeAliasFromGwf('node/meta/predmet'), 'node/var/abstract');
  assert.equal(nodeAliasFromGwf('node/meta/not_define'), 'node/-/not_define');
  assert.equal(nodeAliasToGwf('node/const/abstract'), 'node/const/predmet');
  assert.equal(nodeAliasToGwf('node/const/role'), 'node/const/attribute');

  assert.equal(pairAliasFromGwf('arc/meta/neg/temp'), 'pair/var/neg/temp/orient/accessory');
  assert.equal(pairAliasFromGwf('pair/meta/orient'), 'pair/var/-/-/orient');
  assert.equal(pairAliasFromGwf('pair/const/synonym'), 'pair/const/-/-/noorient');
  assert.equal(pairAliasToGwf('pair/const/-/-/noorient'), 'pair/const/synonym');
  assert.equal(pairAliasToGwf('pair/-/-/-/orient/accessory'), 'arc/-/-');
});

test('a type KBE does not know is reported, not guessed', () => {
  assert.equal(nodeAliasFromGwf('node/const/wat'), undefined);
  assert.equal(nodeAliasFromGwf('node/meta/material'), undefined, 'missing from the KBE map as well');
  assert.equal(nodeAliasFromGwf('toString'), undefined, 'prototype members are not types');
  assert.equal(pairAliasFromGwf('arc/const/pos/perm'), undefined);
  assert.equal(pairAliasFromGwf('pair/const/noorient'), undefined);
});

test('arcs and edges are told apart by the accessory suffix', () => {
  assert.equal(isArcAlias('pair/const/pos/perm/orient/accessory'), true);
  assert.equal(isArcAlias('pair/var/fuz/temp/orient/accessory'), true);
  assert.equal(isArcAlias('pair/-/-/-/orient/accessory'), true);
  for (const alias of [
    'pair/const/-/-/orient',
    'pair/var/-/-/noorient',
    'pair/-/-/-/orient',
    'pair/-/-/-/noorient',
  ] as const) {
    assert.equal(isArcAlias(alias), false, alias);
  }
});

test('modern GWF 2.0 node and pair spellings (perm/super_group/membership) are accepted', () => {
  assert.equal(nodeAliasFromGwf('node/const/perm/general'), 'node/const/general');
  assert.equal(nodeAliasFromGwf('node/const/perm/group'), 'node/const/group');
  assert.equal(nodeAliasFromGwf('node/const/perm/relation'), 'node/const/relation');
  assert.equal(nodeAliasFromGwf('node/const/perm/role'), 'node/const/role');
  assert.equal(nodeAliasFromGwf('node/const/perm/super_group'), 'node/const/abstract');
  assert.equal(nodeAliasFromGwf('node/const/perm/tuple'), 'node/const/tuple');
  assert.equal(nodeAliasFromGwf('node/var/perm/group'), 'node/var/group');

  assert.equal(pairAliasFromGwf('pair/const/-/perm/orient'), 'pair/const/-/-/orient');
  assert.equal(pairAliasFromGwf('pair/var/-/perm/noorient'), 'pair/var/-/-/noorient');
  assert.equal(pairAliasFromGwf('pair/const/pos/perm/orient/membership'), 'pair/const/pos/perm/orient/accessory');
  assert.equal(pairAliasFromGwf('pair/var/neg/temp/orient/membership'), 'pair/var/neg/temp/orient/accessory');
});

test('parseNodeAlias and parsePairAlias decompose every alias consistently with isArcAlias', () => {
  assert.deepEqual(parseNodeAlias('node/const/general'), { constness: 'const', struct: 'general' });
  assert.deepEqual(parseNodeAlias('node/var/group'), { constness: 'var', struct: 'group' });
  assert.deepEqual(parseNodeAlias('node/-/not_define'), { constness: '-', struct: 'not_define' });
  for (const alias of allNodeTypeAliases()) {
    assert.equal(isVarNodeAlias(alias), alias.startsWith('node/var/'), alias);
    assert.equal(isNotDefineNodeAlias(alias), alias === 'node/-/not_define', alias);
  }

  assert.deepEqual(parsePairAlias('pair/var/neg/temp/orient/accessory'), {
    accessory: true,
    oriented: true,
    constness: 'var',
    sign: 'neg',
    temporal: 'temp',
  });
  assert.deepEqual(parsePairAlias('pair/const/-/-/noorient'), {
    accessory: false,
    oriented: false,
    constness: 'const',
    sign: 'undef',
    temporal: 'undef',
  });
  assert.deepEqual(parsePairAlias('pair/-/-/-/orient/accessory'), {
    accessory: true,
    oriented: true,
    constness: 'undef',
    sign: 'undef',
    temporal: 'undef',
  });
  for (const alias of allPairTypeAliases()) {
    assert.equal(parsePairAlias(alias).accessory, isArcAlias(alias), alias);
  }
});
