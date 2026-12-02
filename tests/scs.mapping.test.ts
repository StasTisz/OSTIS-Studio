import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allNodeTypeAliases, allPairTypeAliases } from '../src/core/types.ts';
import {
  SCS_CONNECTOR_BY_PAIR,
  SCS_NODE_BY_ALIAS,
  SCS_RESERVED_KEYNODES,
  SCS_VALID_CONNECTORS,
  escapeScsContent,
  formatScsContent,
  isScsIdtfConst,
  isValidScsSystemIdtf,
  mapNodeToScs,
  mapPairToScs,
} from '../src/serialization/scs/mapping.ts';

test('every pair type maps to a connector that scs.g4 actually allows', () => {
  const aliases = allPairTypeAliases();
  assert.equal(aliases.length, 19);
  assert.equal(Object.keys(SCS_CONNECTOR_BY_PAIR).length, 19);
  for (const alias of aliases) {
    const mapping = mapPairToScs(alias);
    assert.ok(SCS_VALID_CONNECTORS.has(mapping.connector), `${alias} → "${mapping.connector}" is not in scs.g4`);
  }
});

test('exactly the two temporal fuzzy arcs carry a downgrade warning', () => {
  const warned = allPairTypeAliases().filter((alias) => mapPairToScs(alias).warning !== undefined);
  assert.deepEqual(warned, ['pair/const/fuz/temp/orient/accessory', 'pair/var/fuz/temp/orient/accessory']);
  assert.match(mapPairToScs('pair/const/fuz/temp/orient/accessory').warning ?? '', /temporal fuzzy arc/);
  assert.match(mapPairToScs('pair/var/fuz/temp/orient/accessory').warning ?? '', /temporal fuzzy arc/);
});

test('every node type maps to a reserved keynode; only not_define warns', () => {
  const aliases = allNodeTypeAliases();
  assert.equal(aliases.length, 17);
  assert.equal(Object.keys(SCS_NODE_BY_ALIAS).length, 17);
  for (const alias of aliases) {
    const mapping = mapNodeToScs(alias);
    assert.ok(SCS_RESERVED_KEYNODES.has(mapping.keynode), `${alias} → "${mapping.keynode}" is not an scs.g4 keynode`);
  }
  const warned = aliases.filter((alias) => mapNodeToScs(alias).warning !== undefined);
  assert.deepEqual(warned, ['node/-/not_define']);
});

test('constness is preserved from the GWF alias', () => {
  for (const alias of allNodeTypeAliases()) {
    assert.equal(
      mapNodeToScs(alias).constancy,
      alias === 'node/-/not_define' ? 'const' : alias.includes('/const/') ? 'const' : 'var',
      alias,
    );
  }
  assert.equal(mapPairToScs('pair/var/pos/perm/orient/accessory').connector, '_->');
  assert.equal(mapPairToScs('pair/const/pos/perm/orient/accessory').connector, '->');
});

test('the grammar tables are transcribed in full', () => {
  assert.equal(SCS_VALID_CONNECTORS.size, 105, 'non-deprecated connectors of rule `connector`');
  assert.equal(SCS_RESERVED_KEYNODES.size, 26, 'string literals of rule `idtf_lvl1_preffix` (deprecated included)');
  for (const keynode of [
    'sc_node',
    'sc_node_superclass',
    'sc_node_material',
    'sc_node_struct',
    'sc_node_norole_relation',
  ]) {
    assert.ok(SCS_RESERVED_KEYNODES.has(keynode), keynode);
  }
  for (const connector of [
    '->',
    '_->',
    '-|>',
    '_-|>',
    '/>',
    '_/>',
    '..>',
    '_..>',
    '..|>',
    '_..|>',
    '<=>',
    '_<=>',
    '=>',
    '_=>',
    '?.?>',
    '?=>',
    '?<=>',
  ]) {
    assert.ok(SCS_VALID_CONNECTORS.has(connector), connector);
  }
  for (const absent of ['-/>', '~/>', '<>', '>']) {
    assert.ok(!SCS_VALID_CONNECTORS.has(absent), `${absent} is deprecated or absent in 0.10`);
  }
});

test('system identifiers: the sc-machine alphabet and reserved spellings', () => {
  const valid = ['a', 'nrel_main_idtf', '.local', '..node_1', '.._var_1', 'x_9', '_.a'];
  for (const idtf of valid) assert.equal(isValidScsSystemIdtf(idtf), true, idtf);

  const invalid: [string, string][] = [
    ['', 'empty'],
    ['Солнце', 'cyrillic is outside ID_SYSTEM'],
    ['a b', 'space is outside ID_SYSTEM'],
    ['...', 'the ellipsis identifier'],
    ['_...', 'the var ellipsis identifier'],
    ['..', 'dots only'],
    ['.._', 'underscore without a name after dots'],
    ['_', 'underscore only'],
    ['._', 'underscore without a name after a dot'],
    ['a-b', 'dash is outside ID_SYSTEM'],
    ['@alias', '@ is outside ID_SYSTEM'],
    ['a[b', 'bracket is outside ID_SYSTEM'],
  ];
  for (const [idtf, why] of invalid) assert.equal(isValidScsSystemIdtf(idtf), false, `${idtf}: ${why}`);
});

test('isScsIdtfConst replicates TypeResolver::IsConst', () => {
  assert.equal(isScsIdtfConst('a'), true);
  assert.equal(isScsIdtfConst('.a'), true);
  assert.equal(isScsIdtfConst('..a'), true);
  assert.equal(isScsIdtfConst('_a'), false);
  assert.equal(isScsIdtfConst('._a'), false);
  assert.equal(isScsIdtfConst('.._a'), false);
  assert.equal(isScsIdtfConst('a_b'), true, 'an underscore later in the name does not make it var');
});

test('content escaping neutralises every character special inside [...]', () => {
  assert.equal(escapeScsContent(''), '');
  assert.equal(escapeScsContent('[*'), '\\[\\*', 'would otherwise start a contour');
  assert.equal(escapeScsContent('*]'), '\\*\\]');
  assert.equal(escapeScsContent('[a]'), '\\[a\\]');
  assert.equal(escapeScsContent('a\\b'), 'a\\\\b', 'a backslash is doubled first, so later insertions stay intact');
  assert.equal(escapeScsContent('*hello [world] \\ end*'), '\\*hello \\[world\\] \\\\ end\\*');
  assert.equal(escapeScsContent('Юпитер — «тест»'), 'Юпитер — «тест»', 'text characters are left as is');
});

test('content formatting: prefix by constancy, warning for binary, error for empty', () => {
  const string = (data: string) =>
    ({ kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data }) as const;
  const data = (base64: string) =>
    ({ kind: 'data', mimeType: 'image/jpeg', fileName: '', visible: true, data: base64 }) as const;

  assert.deepEqual(formatScsContent(string(''), 'const'), { literal: '[]' });
  assert.deepEqual(formatScsContent(string(''), 'var'), { literal: '_[]' });
  assert.deepEqual(formatScsContent(string('[*'), 'const'), { literal: '[\\[\\*]' });

  const binary = formatScsContent(data('iVBORw0KGgo='), 'const');
  assert.equal(binary.literal, '[iVBORw0KGgo=]');
  assert.equal(binary.warning, 'Binary content embedded as base64 text in sc-link');
  // The mapping layer never normalises base64: the GWF reader already strips whitespace,
  // so the data is emitted verbatim here.
  assert.equal(formatScsContent(data('a\nb'), 'var').literal, '_[a\nb]');

  assert.throws(
    () => formatScsContent({ kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' }, 'const'),
    /Cannot format empty content as sc-link/,
  );
});
