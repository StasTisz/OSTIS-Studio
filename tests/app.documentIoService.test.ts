import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEmptyDocumentResult,
  decodeDocumentBytes,
  decodeGwfDocument,
  decodeSampleDocument,
  decodeScsDocument,
  detectDocumentFormat,
  documentBaseName,
  encodeGwfDocument,
  encodeScsDocument,
  scsReadOptionsFor,
} from '../src/app/documentIoService.ts';
import { byKind, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { OSTIS_LAYOUT_MARKER } from '../src/serialization/scs/layoutSchema.ts';
import { UTF_8 } from '../src/serialization/text/encoding.ts';
import { loadSample } from './helpers/samples.ts';

test('documentBaseName, detectDocumentFormat, scsReadOptionsFor, and createEmptyDocumentResult', () => {
  assert.equal(documentBaseName('ontology.scs'), 'ontology');
  assert.equal(documentBaseName('MODEL.GWF'), 'MODEL');
  assert.equal(documentBaseName('.scs'), 'knowledge_base');
  assert.equal(documentBaseName('plain_name'), 'plain_name');

  assert.equal(detectDocumentFormat('kb.scs'), 'scs');
  assert.equal(detectDocumentFormat('KB.SCS'), 'scs');
  assert.equal(detectDocumentFormat('diagram.gwf'), 'gwf');
  assert.equal(detectDocumentFormat('diagram.xml'), 'gwf');

  assert.deepEqual(scsReadOptionsFor(true), { foldMainIdtf: true });
  assert.deepEqual(scsReadOptionsFor(false), { foldMainIdtf: false, hubBusThreshold: 0 });

  const empty = createEmptyDocumentResult();
  assert.equal(empty.document.elements.size, 0);
  assert.equal(empty.fileName, 'untitled.scs');
  assert.equal(empty.encoding, 'utf-8');
});

test('decodeScsDocument and encodeScsDocument round-trip with and without @ostis-studio-layout:v1', () => {
  const scs = 'concept_cat <- sc_node_class;;\nconcept_cat => nrel_main_idtf: [Кошка] (* <- lang_ru;; *);;\n';

  const compact = decodeScsDocument(scs, 'cats.scs', true);
  assert.equal(compact.encoding, 'utf-8');
  assert.equal(compact.hasLayout, false);
  assert.equal(byKind(compact.document, 'node').length, 1);
  assert.match(compact.toastMessage, /Импортирован cats\.scs/);

  const expanded = decodeScsDocument(scs, 'cats.scs', false);
  assert.ok(byKind(expanded.document, 'node').length > 1, 'non-compact mode preserves nrel_main_idtf triples');

  const node = byKind(compact.document, 'node')[0]!;
  node.pos = { x: 245, y: 135 };

  const withLayout = encodeScsDocument(compact.document, 'cats.gwf', {
    mapStandardKeynodes: true,
    includeLayout: true,
  });
  assert.equal(withLayout.fileName, 'cats.scs');
  assert.ok(withLayout.text.includes(OSTIS_LAYOUT_MARKER));

  const reopened = decodeDocumentBytes(UTF_8.encode(withLayout.text), 'cats.scs', true);
  assert.equal(reopened.hasLayout, true);
  assert.match(reopened.toastMessage, /раскладка восстановлена/);
  assert.deepEqual(byKind(reopened.document, 'node')[0]?.pos, { x: 245, y: 135 });

  const plain = encodeScsDocument(compact.document, 'cats.scs', {
    mapStandardKeynodes: true,
    includeLayout: false,
  });
  assert.equal(plain.text.includes(OSTIS_LAYOUT_MARKER), false);
});

test('decodeGwfDocument, decodeSampleDocument, and encodeGwfDocument preserve charset and report 0.10 downgrade warnings', () => {
  const sunBytes = loadSample('sun_system.gwf');
  const gwf = decodeGwfDocument(sunBytes, 'sun_system.gwf');
  assert.equal(gwf.encoding, 'windows-1251');
  assert.equal(gwf.warnings.length, 0);
  assert.equal(gwf.toastMessage, 'Открыт sun_system.gwf');

  const sample = decodeSampleDocument('gwf', sunBytes, 'sun_system.gwf', true);
  assert.equal(sample.encoding, 'windows-1251');
  assert.equal(sample.toastMessage, 'Открыт sun_system.gwf');

  const doc010 = createDocument();
  const a = createNode(doc010, { scType: ScType.ConstNode.value, systemIdtf: 'a', pos: { x: 0, y: 0 } });
  const b = createNode(doc010, { scType: ScType.ConstNode.value, systemIdtf: 'b', pos: { x: 100, y: 0 } });
  createPair(doc010, { scType: ScType.ConstActualTempPosArc.value, beginId: a.id, endId: b.id });

  const encoded = encodeGwfDocument(doc010, 'actual_demo.scs', 'utf-8');
  assert.equal(encoded.fileName, 'actual_demo.gwf');
  assert.equal(encoded.warnings.length, 1);
  assert.match(encoded.toastMessage, /предупреждений 0\.10→GWF: 1/);
});
