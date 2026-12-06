import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byKind } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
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
  assert.throws(() => readGwf(UTF_8.encode('<GWF/>')), GwfError);
  assert.throws(() => readGwf(UTF_8.encode('')), GwfError);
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
