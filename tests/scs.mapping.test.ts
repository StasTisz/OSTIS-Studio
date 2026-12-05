import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType } from '../src/core/types.ts';
import {
  SC_TYPE_TO_SCS_CONNECTOR,
  SCS_CONNECTOR_BY_PAIR,
  SCS_RESERVED_KEYNODES,
  SCS_VALID_CONNECTORS,
  escapeScsContent,
  formatScsContent,
  isScsIdtfConst,
  isValidScsSystemIdtf,
  mapNodeToScs,
  mapPairToScs,
} from '../src/serialization/scs/mapping.ts';

test('every canonical 0.10 pair type and all 54 connector bitmasks map cleanly to scs.g4', () => {
  assert.equal(CANONICAL_PAIR_TYPES_010.length, 25);
  assert.equal(SC_TYPE_TO_SCS_CONNECTOR.size, 54);
  assert.equal(SCS_CONNECTOR_BY_PAIR.size, 54);
  for (const scType of CANONICAL_PAIR_TYPES_010) {
    const mapping = mapPairToScs(scType);
    assert.ok(
      SCS_VALID_CONNECTORS.has(mapping.connector),
      `0x${scType.toString(16)} → "${mapping.connector}" is not in scs.g4`,
    );
    assert.equal(mapping.warning, undefined);
  }
  for (const [scType, connector] of SC_TYPE_TO_SCS_CONNECTOR) {
    assert.ok(SCS_VALID_CONNECTORS.has(connector));
    assert.equal(mapPairToScs(scType).connector, connector);
  }
});

test('only legacy GWF temporal fuzzy pairs carry a downgrade warning', () => {
  const constLegacy = mapPairToScs(ScType.ConstFuzArc.value, true);
  const varLegacy = mapPairToScs(ScType.VarFuzArc.value, true);
  assert.equal(constLegacy.connector, '/>');
  assert.equal(varLegacy.connector, '_/>');
  assert.match(constLegacy.warning ?? '', /temporal fuzzy arc/);
  assert.match(varLegacy.warning ?? '', /temporal fuzzy arc/);
});

test('every node type (including legacy material) maps to a reserved keynode; only unspecified constancy warns', () => {
  const allNodeTypes = [...CANONICAL_NODE_TYPES_010, ScType.ConstNodeMaterial.value, ScType.VarNodeMaterial.value];
  assert.equal(allNodeTypes.length, 17);
  for (const scType of allNodeTypes) {
    const mapping = mapNodeToScs(scType);
    assert.ok(
      SCS_RESERVED_KEYNODES.has(mapping.keynode),
      `0x${scType.toString(16)} → "${mapping.keynode}" is not an scs.g4 keynode`,
    );
  }
  const warned = allNodeTypes.filter((scType) => mapNodeToScs(scType).warning !== undefined);
  assert.deepEqual(warned, [ScType.Node.value]);
  assert.equal(mapNodeToScs(ScType.ConstNodeLink.value).keynode, 'sc_link');
  assert.equal(mapNodeToScs(ScType.ConstNodeLinkClass.value).keynode, 'sc_link_class');
});

test('constness is preserved from ScType bits', () => {
  const allNodeTypes = [...CANONICAL_NODE_TYPES_010, ScType.ConstNodeMaterial.value, ScType.VarNodeMaterial.value];
  for (const scType of allNodeTypes) {
    assert.equal(
      mapNodeToScs(scType).constancy,
      ScType.from(scType).isVar() ? 'var' : 'const',
      `0x${scType.toString(16)}`,
    );
  }
  assert.equal(mapPairToScs(ScType.VarPermPosArc.value).connector, '_->');
  assert.equal(mapPairToScs(ScType.ConstPermPosArc.value).connector, '->');
  assert.equal(mapPairToScs(ScType.ConstActualTempPosArc.value).connector, '~>');
  assert.equal(mapPairToScs(ScType.ConstInactualTempPosArc.value).connector, '%>');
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

  const urlConst = formatScsContent(
    { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net/doc' },
    'const',
  );
  assert.deepEqual(urlConst, { literal: '"https://ostis.net/doc"' });
  const urlVar = formatScsContent(
    { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net/doc' },
    'var',
  );
  assert.equal(urlVar.literal, '"https://ostis.net/doc"');
  assert.match(urlVar.warning ?? '', /URL sc-link literals/);

  assert.throws(
    () => formatScsContent({ kind: 'empty', mimeType: '', fileName: '', visible: true, data: '' }, 'const'),
    /Cannot format empty content as sc-link/,
  );
});
