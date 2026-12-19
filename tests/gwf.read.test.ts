import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byKind, validateDocument } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { GWF_IDTF_POS_KEY, GWF_LEGACY_TYPE_KEY, isLegacyTemporalFuzzyPair } from '../src/serialization/gwf/format.ts';
import { UTF_8, WINDOWS_1251, type ByteEncoding } from '../src/serialization/text/encoding.ts';
import { GwfError, readGwf } from '../src/serialization/gwf/read.ts';

/** A minimal GWF file with the given objects inside <staticSector>. */
function gwf(inner: string, encoding: ByteEncoding = UTF_8, version = '1.6'): Uint8Array {
  const xml = `<?xml version="1.0" encoding="${encoding.xmlLabel}"?>\n<GWF version="${version}"><staticSector>${inner}</staticSector></GWF>`;
  return encoding.encode(xml);
}

const NODE = (extra = '', content = '<content type="0" mime_type="" file_name=""/>') =>
  `<node type="node/const/general_node" idtf="a" id="1" parent="0" x="10" y="20"${extra}>${content}</node>`;

const PAIR = (type: string, id = 2) =>
  `<pair type="${type}" idtf="" id="${id}" parent="0" id_b="1" id_e="1" b_x="0" b_y="0" e_x="0" e_y="0" dotBBalance="0" dotEBalance="0"><points/></pair>`;

test('rejects documents that are not GWF', () => {
  assert.throws(
    () => readGwf(UTF_8.encode('<foo/>')),
    (error: unknown) => error instanceof GwfError && /root element is <foo>/.test(error.message),
  );
  assert.throws(
    () => readGwf(UTF_8.encode('<GWF/>')),
    (error: unknown) => error instanceof GwfError && /Unsupported GWF version ""/.test(error.message),
  );
  assert.throws(
    () => readGwf(UTF_8.encode('')),
    (error: unknown) =>
      error instanceof GwfError && /Not well-formed XML: the document has no root element/.test(error.message),
  );
});

test('accepts only the GWF versions KBE accepts', () => {
  assert.throws(() => readGwf(gwf(NODE(), UTF_8, '3.0')), /Unsupported GWF version "3\.0"/);
  assert.throws(() => readGwf(UTF_8.encode('<GWF><staticSector/></GWF>')), /Unsupported GWF version ""/);
  assert.equal(readGwf(gwf(NODE(), UTF_8, '2.0')).document.gwf?.version, '2.0');
});

test('requires a static sector', () => {
  assert.throws(() => readGwf(UTF_8.encode('<GWF version="1.6"/>')), /has no <staticSector> element/);
});

test('names the broken object and what is wrong with it', () => {
  const cases: [string, RegExp][] = [
    [NODE(' data="x"').replace(' idtf="a"', ''), /<node id="1"> has no "idtf" attribute/],
    [
      NODE().replace('node/const/general_node', 'node/const/wat'),
      /<node id="1">: unknown node type "node\/const\/wat"/,
    ],
    [NODE('', ''), /<node id="1"> has no <content> element/],
    [NODE('', '<content mime_type="" file_name=""/>'), /<content> in <node id="1"> has no "type" attribute/],
    [NODE('', '<content type="5" mime_type="" file_name=""/>'), /<content> type "5" is not supported/],
    [
      NODE('', '<content type="0" mime_type="" file_name="" content_visibility="maybe"/>'),
      /content visibility must be "true" or "false"/,
    ],
    [NODE(' idtf_pos="left"'), /"idtf_pos" is not an integer/],
    [NODE().replace(' x="10"', ' x="ten"'), /"x" is not a number \("ten"\)/],
    [PAIR('pair/wat'), /<pair id="2">: unknown pair type "pair\/wat"/],
    [PAIR('pair/orient').replace(' dotBBalance="0"', ''), /<pair id="2"> has no "dotBBalance" attribute/],
    [
      `<bus type="" idtf="" id="3" parent="0" owner="1" b_x="a" b_y="0" e_x="1" e_y="1"><points/></bus>`,
      /<bus id="3">: "b_x" is not a number/,
    ],
    [
      PAIR('pair/orient').replace('<points/>', '<points><point x="0"/></points>'),
      /<point> in <pair id="2"> has no "y" attribute/,
    ],
  ];
  for (const [inner, expected] of cases) assert.throws(() => readGwf(gwf(inner)), expected, inner);
});

test('reports malformed XML with its position', () => {
  // The attribute value ends, and the next token is "<" — the parser names that position.
  assert.throws(
    () =>
      readGwf(
        UTF_8.encode('<GWF version="1.6"><staticSector><node type="node/const/general_node"</staticSector></GWF>'),
      ),
    (error: unknown) =>
      error instanceof GwfError && /Not well-formed XML: expected a name \(line 1, column 70\)/.test(error.message),
  );
  assert.throws(() => readGwf(UTF_8.encode('<!DOCTYPE GWF><GWF version="1.6"/>')), /DOCTYPE/);
});

test('refuses two objects with the same id', () => {
  assert.throws(() => readGwf(gwf(NODE().replace('id="1"', 'id="7"') + PAIR('pair/orient', 7))), /Duplicate id "7"/);
});

test('skips unknown elements with a warning and without failing', () => {
  const { document, warnings } = readGwf(gwf(`${NODE()}<hologram scale="2"/>`));
  assert.equal(document.elements.size, 1);
  assert.deepEqual(warnings, ['Element <hologram> is not part of GWF and was ignored']);
});

test('reads windows-1251 files and records the charset', () => {
  const { document } = readGwf(gwf(NODE().replace('idtf="a"', 'idtf="проверка"'), WINDOWS_1251));
  assert.equal(document.gwf?.encoding, 'windows-1251');
  assert.equal(byKind(document, 'node')[0]?.mainIdtfs['lang_ru'], 'проверка');
  assert.equal(byKind(document, 'node')[0]?.systemIdtf, '');
});

test('reads files without an XML declaration as UTF-8', () => {
  const { document } = readGwf(UTF_8.encode(`<GWF version="2.0"><staticSector>${NODE()}</staticSector></GWF>`));
  assert.equal(document.gwf?.encoding, 'utf-8');
  assert.equal(document.elements.size, 1);
});

test('reads text content the way KBE writes it: a single CDATA node', () => {
  const inner = NODE(
    '',
    '<content type="1" mime_type="content/term" content_visibility="false" file_name=""><![CDATA[привет <b>мир</b>]]></content>',
  );
  const content = byKind(readGwf(gwf(inner)).document, 'node')[0]?.content;
  assert.deepEqual(content, {
    kind: 'string',
    mimeType: 'content/term',
    fileName: '',
    visible: false,
    data: 'привет <b>мир</b>',
  });
});

test('the legacy show_content hides content unless content_visibility says otherwise', () => {
  const withText = (extra = '', visibility = '') =>
    NODE(
      ` show_content="false"${extra}`,
      `<content type="1" mime_type="content/term" file_name=""${visibility}><![CDATA[текст]]></content>`,
    );
  assert.equal(byKind(readGwf(gwf(withText())).document, 'node')[0]?.content.visible, false);
  assert.equal(
    byKind(readGwf(gwf(withText('', ' content_visibility="true"'))).document, 'node')[0]?.content.visible,
    true,
  );
  assert.equal(
    byKind(readGwf(gwf(withText('', ' content_visibility="false"'))).document, 'node')[0]?.content.visible,
    false,
  );
});

test('binary content spread over lines is glued back into one base64 string', () => {
  const content = '<content type="4" mime_type="image/jpeg" file_name="">/9j/4AAQ\n\nSkZJRg==</content>';
  assert.equal(byKind(readGwf(gwf(NODE('', content))).document, 'node')[0]?.content.data, '/9j/4AAQSkZJRg==');
});

test('accepts the deprecated pair spellings old tools wrote', () => {
  for (const [gwfType, scType] of [
    ['pair/rail/noorient', ScType.VarCommonEdge.value],
    ['pair/rail2/orient', ScType.VarCommonArc.value],
    ['pair/const/synonym', ScType.ConstCommonEdge.value],
    ['arc/meta/pos', ScType.VarPermPosArc.value],
    ['arc/const/neg/temp', ScType.ConstTempNegArc.value],
    ['arc/-/-', ScType.MembershipArc.value],
  ] as const) {
    assert.equal(byKind(readGwf(gwf(PAIR(gwfType))).document, 'pair')[0]?.scType, scType, gwfType);
  }
});

test('reads objects whatever their order in the file', () => {
  const bus = `<bus type="" idtf="" id="3" parent="0" owner="1" b_x="10" b_y="20" e_x="40" e_y="20"><points><point x="25" y="30"/></points></bus>`;
  const arc = `<arc type="arc/const/pos" idtf="" id="4" parent="0" id_b="3" id_e="2" b_x="0" b_y="0" e_x="0" e_y="0" dotBBalance="0.5" dotEBalance="0"><points/></arc>`;
  const dangling = PAIR('pair/orient', 8).replace('id_b="1"', 'id_b="9"');
  const { document } = readGwf(gwf(arc + dangling + bus + NODE().replace('id="1"', 'id="2"')));
  assert.deepEqual([...document.elements.keys()], ['4', '8', '3', '2'], 'file order is kept');
  const theBus = byKind(document, 'bus')[0];
  assert.deepEqual(theBus?.points, [
    { x: 10, y: 20 },
    { x: 25, y: 30 },
    { x: 40, y: 20 },
  ]);
});

test('rejects non-finite numbers, unsafe integers, reserved/empty ids, unknown/invalid charsets, and malformed 4/5/6-part types', () => {
  const cases: [Uint8Array, RegExp][] = [
    [gwf(NODE().replace('x="10"', 'x="1e400"')), /<node id="1">: "x" is out of finite number range/],
    [gwf(NODE().replace('y="20"', 'y="-1e400"')), /<node id="1">: "y" is out of finite number range/],
    [gwf(NODE(' idtf_pos="99999999999999999999"')), /<node id="1">: "idtf_pos" is out of safe integer range/],
    [gwf(NODE().replace('id="1"', 'id=""')), /invalid "id" attribute \(""\)/],
    [gwf(NODE().replace('id="1"', 'id="0"')), /invalid "id" attribute \("0"\)/],
    [
      UTF_8.encode('<?xml version="1.0" encoding="no-such-charset"?><GWF version="2.0"><staticSector/></GWF>'),
      /Unsupported or invalid text encoding/,
    ],
    [
      Uint8Array.from([
        0xef,
        0xbb,
        0xbf,
        ...WINDOWS_1251.encode(
          '<?xml version="1.0" encoding="windows-1251"?><GWF version="1.6"><staticSector><node type="node/const/general_node" idtf="Привет" id="1" parent="0" x="0" y="0"><content type="0" mime_type="" file_name=""/></node></staticSector></GWF>',
        ),
      ]),
      /Unsupported or invalid text encoding: Bytes cannot be decoded as utf-8/,
    ],
    [
      gwf(NODE().replace('node/const/general_node', 'node/GARBAGE/perm/not_define')),
      /<node id="1">: unknown node type "node\/GARBAGE\/perm\/not_define"/,
    ],
    [
      gwf(NODE().replace('node/const/general_node', 'node/const/perm/toString')),
      /<node id="1">: unknown node type "node\/const\/perm\/toString"/,
    ],
    [gwf(PAIR('pair/const/-/GARBAGE/orient')), /<pair id="2">: unknown pair type "pair\/const\/-\/GARBAGE\/orient"/],
    [
      gwf(PAIR('pair/-/GARBAGE1/GARBAGE2/orient/accessory')),
      /<pair id="2">: unknown pair type "pair\/-\/GARBAGE1\/GARBAGE2\/orient\/accessory"/,
    ],
  ];

  for (const [bytes, expected] of cases) {
    assert.throws(
      () => readGwf(bytes),
      (error: unknown) => error instanceof GwfError && expected.test(error.message),
    );
  }

  // Error messages for an element's own attributes must NOT duplicate the element context (H5-m6)
  assert.throws(
    () => readGwf(gwf(NODE().replace('x="10"', 'x="bad"'))),
    (error: unknown) =>
      error instanceof GwfError &&
      error.message === '<node id="1">: "x" is not a number ("bad")' &&
      !error.message.includes('in <node id="1">'),
  );
});

test('blocks gwf: / content: attribute injection and safely preserves __proto__ / toString ids and extra keys', () => {
  const injectedXml = [
    NODE(' gwf:idtf_pos="bad" gwf:custom="42" content:leak="1" __proto__="safe_val"'),
    `<pair type="pair/const/orient" idtf="" id="2" parent="0" id_b="1" id_e="1" b_x="0" b_y="0" e_x="0" e_y="0" dotBBalance="0" dotEBalance="0" gwf:legacyType="arc/const/fuz/temp"><points/></pair>`,
    NODE().replace('id="1"', 'id="__proto__"').replace('idtf="a"', 'idtf="p"'),
    NODE().replace('id="1"', 'id="toString"').replace('idtf="a"', 'idtf="t"'),
  ].join('');

  const { document, warnings } = readGwf(gwf(injectedXml, UTF_8, '2.0'));
  assert.equal(warnings.length, 4);
  assert.ok(warnings.every((w) => /reserved attribute/.test(w)));

  const node1 = document.elements.get('1');
  assert.ok(node1 !== undefined && node1.kind === 'node');
  assert.equal(node1.extra?.[GWF_IDTF_POS_KEY], undefined);
  assert.equal(node1.extra?.['gwf:custom'], undefined);
  assert.equal(node1.extra?.['content:leak'], undefined);
  assert.equal(Object.hasOwn(node1.extra ?? {}, '__proto__'), true);
  assert.equal(node1.extra?.['__proto__'], 'safe_val');
  assert.equal(Object.getPrototypeOf(node1.extra), Object.prototype);

  const pair2 = document.elements.get('2');
  assert.ok(pair2 !== undefined && pair2.kind === 'pair');
  assert.equal(pair2.extra?.[GWF_LEGACY_TYPE_KEY], undefined);
  assert.equal(isLegacyTemporalFuzzyPair(pair2), false);

  assert.ok(document.elements.has('__proto__'));
  assert.ok(document.elements.has('toString'));
});

test('broken student GWF files (parent cycles, dangling refs, degenerate contours) load per KBE contract and are caught by validateDocument', () => {
  const broken = [
    `<contour type="" idtf="" id="c1" parent="c2"><points/></contour>`,
    `<contour type="" idtf="" id="c2" parent="c1"><points><point x="0" y="0"/><point x="10" y="10"/></points></contour>`,
    `<contour type="" idtf="" id="c3" parent="c3"><points><point x="0" y="0"/><point x="10" y="0"/><point x="10" y="10"/></points></contour>`,
    NODE().replace('id="1"', 'id="n1"'),
    `<pair type="pair/orient" idtf="" id="p1" parent="0" id_b="missing_b" id_e="missing_e" b_x="0" b_y="0" e_x="0" e_y="0" dotBBalance="0" dotEBalance="0"><points/></pair>`,
    `<bus type="" idtf="" id="b1" parent="0" owner="missing_owner" b_x="0" b_y="0" e_x="10" e_y="10"><points/></bus>`,
  ].join('');

  const { document, warnings } = readGwf(gwf(broken, UTF_8, '2.0'));
  assert.deepEqual(warnings, []);
  assert.equal(byKind(document, 'contour').length, 3);
  assert.equal(byKind(document, 'contour')[0]?.points.length, 0);
  assert.equal(byKind(document, 'contour')[1]?.points.length, 2);

  const issues = validateDocument(document);
  assert.ok(issues.some((i) => i.elementId === 'c1' && /parentId cycle/.test(i.message)));
  assert.ok(issues.some((i) => i.elementId === 'c1' && /fewer than three points/.test(i.message)));
  assert.ok(issues.some((i) => i.elementId === 'c2' && /fewer than three points/.test(i.message)));
  assert.ok(issues.some((i) => i.elementId === 'c3' && /contains itself/.test(i.message)));
  assert.ok(issues.some((i) => i.elementId === 'p1' && /begin object "missing_b" does not exist/.test(i.message)));
  assert.ok(issues.some((i) => i.elementId === 'p1' && /end object "missing_e" does not exist/.test(i.message)));
  assert.ok(issues.some((i) => i.elementId === 'b1' && /owner node "missing_owner" does not exist/.test(i.message)));
});
