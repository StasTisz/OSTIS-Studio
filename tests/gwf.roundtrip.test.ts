import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byKind, createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { getDisplayIdtf, type ScgDocument } from '../src/core/model.ts';
import { ScType } from '../src/core/types.ts';
import { UTF_8, WINDOWS_1251, byteEncoding } from '../src/serialization/text/encoding.ts';
import { GwfError, readGwf } from '../src/serialization/gwf/read.ts';
import { gwfToXml, writeGwf } from '../src/serialization/gwf/write.ts';
import { loadSample, sampleNames } from './helpers/samples.ts';

const ENCODINGS = ['utf-8', 'windows-1251'] as const;
const VERSIONS = ['1.6', '2.0'] as const;

function elementsOf(document: ScgDocument): unknown[] {
  return [...document.elements.values()];
}

/** Writes the document in every charset and dialect and compares what comes back. */
function assertRoundTrip(document: ScgDocument, label: string, expectedWarnings = 0): void {
  for (const encoding of ENCODINGS) {
    for (const version of VERSIONS) {
      const what = `${label} as ${encoding} / GWF ${version}`;
      const bytes = writeGwf(document, { encoding, version });
      const reread = readGwf(bytes);
      assert.equal(reread.warnings.length, expectedWarnings, what);
      assert.equal(reread.document.gwf?.encoding, encoding, what);
      assert.equal(reread.document.gwf?.version, version, what);
      assert.deepEqual(elementsOf(reread.document), elementsOf(document), what);
      // Stable output: rewriting what was read reproduces the same bytes.
      assert.deepEqual(writeGwf(reread.document), bytes, what);
    }
  }
}

test('a written sample reads back as the same document', () => {
  for (const name of sampleNames()) {
    assertRoundTrip(readGwf(loadSample(name)).document, name, name === 'test2.gwf' ? 2 : 0);
  }
});

test('the file is laid out the way KBE lays it out', () => {
  const document = readGwf(loadSample('sun_system.gwf')).document;
  const xml = gwfToXml(document, '2.0', UTF_8);
  assert.ok(
    xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<GWF version="2.0">\n    <staticSector>\n        <node '),
  );
  assert.ok(xml.endsWith('    </staticSector>\n</GWF>\n'));
  assert.match(
    xml,
    /<node type="node\/const\/predmet" idtf="Фобос" shapeColor="255" id="88007400" parent="0" left="0" top="0" right="45" bottom="25" textColor="164" text_angle="0" text_font="Times New Roman \[Arial\]" font_size="10" x="207" y="483" haveBus="false" idtf_pos="0">\n {12}<content type="0" mime_type="" content_visibility="true" file_name=""\/>\n {8}<\/node>/,
  );
  assert.match(
    xml,
    /<bus type="" idtf="" shapeColor="0" id="88282224" parent="0" owner="88678056" b_x="69" b_y="129\.5" e_x="69" e_y="506">\n {12}<points\/>\n {8}<\/bus>/,
  );
  assert.match(
    xml,
    /<arc type="arc\/const\/pos" idtf="" shapeColor="0" id="80589384" parent="0" id_b="88282224" id_e="88007400" b_x="0" b_y="0" e_x="207" e_y="483" dotBBalance="0\.938911" dotEBalance="0">/,
  );
});

test('a GWF 1.6 document keeps its legacy show_content marker, a 2.0 one does not carry it', () => {
  const document = readGwf(loadSample('test1.gwf')).document;
  const node = byKind(document, 'node')[0];
  assert.ok(node && !node.content.visible);
  assert.match(gwfToXml(document, '1.6', UTF_8), /show_content="false"/);
  assert.doesNotMatch(gwfToXml(document, '2.0', UTF_8), /show_content/);
});

test('text outside windows-1251 is stored as character references and restored on reading', () => {
  const document = createDocument();
  const idtf = '日本語 ✓ — «тест»';
  createNode(document, { scType: ScType.ConstNode.value, mainIdtfs: { lang_en: idtf } });
  const bytes = writeGwf(document, { encoding: 'windows-1251' });
  const node = byKind(readGwf(bytes).document, 'node')[0];
  assert.ok(node);
  assert.equal(getDisplayIdtf(node), idtf);
  // Numeric references are what Qt's writer emits too, so the file stays valid for KBE.
  assert.match(WINDOWS_1251.decode(bytes), /idtf="&#26085;&#26412;&#35486; &#10003; — «тест»"/);
});

test('binary and multi-line text content survive both charsets', () => {
  const document = createDocument();
  createNode(document, {
    scType: ScType.ConstNode.value,
    content: { kind: 'data', mimeType: 'image/png', data: 'iVBORw0KGgo=\n' },
  });
  createNode(document, {
    scType: ScType.ConstNode.value,
    content: { kind: 'string', mimeType: 'content/term', data: 'Строка 1\nСтрока <b>2</b> & <?xml?>' },
  });
  for (const encoding of ENCODINGS) {
    const reread = readGwf(writeGwf(document, { encoding })).document;
    assert.deepEqual(
      byKind(reread, 'node').map((node) => [node.content.kind, node.content.data]),
      [
        ['data', 'iVBORw0KGgo='],
        ['string', 'Строка 1\nСтрока <b>2</b> & <?xml?>'],
      ],
      encoding,
    );
  }
});

test('content with "]]>" is written as escaped text so that KBE reads it in full', () => {
  const document = createDocument();
  createNode(document, {
    scType: ScType.ConstNode.value,
    content: { kind: 'string', mimeType: 'content/term', data: 'a]]>b' },
  });
  const xml = gwfToXml(document, '2.0', UTF_8);
  assert.match(xml, /<content [^>]*>a\]\]&gt;b<\/content>/);
  assert.doesNotMatch(xml, /CDATA/);
  assertRoundTrip(document, 'content with ]]>');

  // The ordinary case is a single CDATA node, as in files written by KBE.
  createNode(document, {
    scType: ScType.ConstNode.value,
    content: { kind: 'string', mimeType: 'content/term', data: '<i>обычный</i> текст' },
  });
  assert.match(gwfToXml(document, '2.0', UTF_8), /<content [^>]*><!\[CDATA\[<i>обычный<\/i> текст\]\]><\/content>/);
});

test('content that windows-1251 cannot hold is refused in that charset instead of being corrupted', () => {
  const document = createDocument();
  createNode(document, {
    scType: ScType.ConstNode.value,
    content: { kind: 'string', mimeType: 'content/term', data: '日本語' },
  });
  assert.throws(() => writeGwf(document, { encoding: 'windows-1251' }), GwfError);
  assert.ok(writeGwf(document, { encoding: 'utf-8' }).length > 0);
});

test('a new document with every kind of object reads back unchanged', () => {
  const document = createDocument();
  const a = createNode(document, {
    scType: ScType.ConstNodeClass.value,
    mainIdtfs: { lang_ru: 'множество' },
    pos: { x: 0, y: 0 },
  });
  const b = createNode(document, {
    scType: ScType.ConstNodeSuperclass.value,
    mainIdtfs: { lang_ru: 'точка' },
    pos: { x: 120, y: 60 },
  });
  const bus = createBus(document, {
    ownerId: a.id,
    points: [
      { x: 12, y: 0 },
      { x: 40, y: -20 },
      { x: 70, y: 0 },
    ],
  });
  createPair(document, {
    scType: ScType.ConstPermPosArc.value,
    beginId: bus.id,
    endId: b.id,
    beginDot: 0.5,
    endDot: 0.25,
    points: [{ x: 90, y: 30 }],
  });
  createPair(document, { scType: ScType.VarCommonEdge.value, beginId: a.id, endId: b.id });
  const contour = createContour(document, {
    points: [
      { x: -10, y: -10 },
      { x: 200, y: -10 },
      { x: 200, y: 120 },
      { x: -10, y: 120 },
    ],
  });
  createPair(document, { scType: ScType.CommonArc.value, beginId: b.id, endId: contour.id, parentId: contour.id });
  assertRoundTrip(document, 'new document');

  const xml = gwfToXml(document, '2.0', UTF_8);
  // haveBus and b_x…e_y are not stored in the model: the writer derives them.
  assert.match(xml, /<node [^>]*id="1" [^>]*haveBus="true"/);
  assert.match(xml, /<node [^>]*id="2" [^>]*haveBus="false"/);
  assert.match(
    xml,
    /<arc type="arc\/const\/pos" [^>]*id_b="3" id_e="2" b_x="0" b_y="0" e_x="120" e_y="60" dotBBalance="0\.5" dotEBalance="0\.25">\n {12}<points>\n {16}<point x="90" y="30"\/>\n {12}<\/points>/,
  );
  assert.match(
    xml,
    /<pair type="pair\/var\/noorient" idtf="" shapeColor="0" id="5" parent="0" id_b="1" id_e="2" b_x="0" b_y="0" e_x="120" e_y="60" dotBBalance="0" dotEBalance="0">\n {12}<points\/>/,
  );
  assert.match(
    xml,
    /<bus type="" [^>]*owner="1" b_x="12" b_y="0" e_x="70" e_y="0">\n {12}<points>\n {16}<point x="40" y="-20"\/>\n {12}<\/points>/,
  );
  assert.match(
    xml,
    /<contour type="" [^>]*id="6" parent="0">\n {12}<points>(\n {16}<point x="-?\d+" y="-?\d+"\/>){4}\n {12}<\/points>/,
  );
  assert.match(xml, /<pair type="pair\/orient" [^>]*id_b="2" id_e="6" b_x="120" b_y="60" e_x="95" e_y="55"/);
});

test('writing defaults to the charset and dialect the document was read with', () => {
  const document = readGwf(loadSample('sun_system.gwf')).document;
  assert.ok(document.gwf?.encoding === 'windows-1251' && document.gwf?.version === '1.6');
  const firstLine = byteEncoding('windows-1251').decode(writeGwf(document)).split('\n')[0];
  assert.equal(firstLine, '<?xml version="1.0" encoding="windows-1251"?>');
  assert.match(
    byteEncoding('utf-8').decode(writeGwf(createDocument())).split('\n').slice(0, 2).join('\n'),
    /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<GWF version="2\.0">$/,
  );
});

test('attributes the model does not know are kept and written back', () => {
  const source = `
    <node type="node/const/general_node" idtf="будущее" id="1" parent="0" x="5" y="6" z_order="7">
      <content type="0" mime_type="" file_name="" lang="ru"/>
    </node>`.trim();
  const bytes = UTF_8.encode(`<GWF version="2.0"><staticSector>${source}</staticSector></GWF>`);
  const document = readGwf(bytes).document;
  assert.deepEqual(byKind(document, 'node')[0]?.extra, { z_order: '7', 'content/lang': 'ru' });
  assertRoundTrip(document, 'unknown attributes');
  assert.match(gwfToXml(document, '2.0', UTF_8), /idtf_pos="0" z_order="7">/);
  assert.match(gwfToXml(document, '2.0', UTF_8), /file_name="" lang="ru"\/>/);
});

test('a document cannot be written with values GWF cannot express', () => {
  const document = createDocument();
  const node = createNode(document, { scType: ScType.ConstNode.value });
  node.pos.x = Number.NaN;
  assert.throws(() => writeGwf(document), GwfError);
});
