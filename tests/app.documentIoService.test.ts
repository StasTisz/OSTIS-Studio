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
import { GwfError } from '../src/serialization/gwf/read.ts';
import { ScsParseError } from '../src/serialization/scs/error.ts';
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

  // Clean GWF export with 0 warnings + round-trip via decodeDocumentBytes('.gwf') and fallback extension
  const cleanDoc = createDocument();
  const n1 = createNode(cleanDoc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', pos: { x: 10, y: 20 } });
  const n2 = createNode(cleanDoc, { scType: ScType.ConstNodeClass.value, systemIdtf: 'n2', pos: { x: 120, y: 20 } });
  createPair(cleanDoc, { scType: ScType.ConstPermPosArc.value, beginId: n1.id, endId: n2.id });
  const cleanEncoded = encodeGwfDocument(cleanDoc, 'clean.scs', 'windows-1251');
  assert.equal(cleanEncoded.warnings.length, 0);
  assert.equal(cleanEncoded.toastMessage, 'Сохранён clean.gwf (windows-1251)');

  const decodedGwfBytes = decodeDocumentBytes(cleanEncoded.bytes, 'clean.gwf', true);
  assert.equal(decodedGwfBytes.encoding, 'windows-1251');
  assert.equal(byKind(decodedGwfBytes.document, 'node').length, 2);
  assert.equal(byKind(decodedGwfBytes.document, 'pair').length, 1);

  const decodedFallbackExt = decodeDocumentBytes(cleanEncoded.bytes, 'clean.txt', true);
  assert.equal(decodedFallbackExt.encoding, 'windows-1251');
  assert.equal(byKind(decodedFallbackExt.document, 'node').length, 2);
});

test('decodeScsDocument handles partial @ostis-studio-layout:v1, decodeSampleDocument(scs), and warning toast branches', () => {
  // 1. Partial layout: node `a` is pinned at (321, 123), newly added node `b` is laid out incrementally without moving `a`
  const baseDoc = createDocument();
  createNode(baseDoc, { scType: ScType.ConstNode.value, systemIdtf: 'a', pos: { x: 321, y: 123 } });
  const withLayout = encodeScsDocument(baseDoc, 'partial.scs', {
    mapStandardKeynodes: false,
    includeLayout: true,
  });
  const markerIdx = withLayout.text.indexOf(`/* ${OSTIS_LAYOUT_MARKER}`);
  assert.ok(markerIdx >= 0);
  const editedScs = `${withLayout.text.slice(0, markerIdx)}a -> b;;\n${withLayout.text.slice(markerIdx)}`;

  const partial = decodeScsDocument(editedScs, 'partial.scs', true);
  assert.equal(partial.hasLayout, true);
  const nodes = byKind(partial.document, 'node');
  const nodeA = nodes.find((n) => n.systemIdtf === 'a');
  const nodeB = nodes.find((n) => n.systemIdtf === 'b');
  assert.ok(nodeA !== undefined && nodeB !== undefined);
  assert.deepEqual(nodeA.pos, { x: 321, y: 123 }, 'pinned node must keep its restored coordinates');
  assert.ok(
    Math.hypot(nodeB.pos.x - nodeA.pos.x, nodeB.pos.y - nodeA.pos.y) > 20,
    'unpinned newly added node must be laid out away from pinned node',
  );

  // 2. Warning toast branch in decodeScsDocument without layout (deprecated connector -> hasLayout=false + warning)
  const scsWithWarn = decodeScsDocument('a > b;;\n', 'warn.scs', true);
  assert.equal(scsWithWarn.hasLayout, false);
  assert.ok(scsWithWarn.warnings.length >= 1);
  assert.match(scsWithWarn.toastMessage, /Импортирован warn\.scs \(предупреждений: \d+\)/);

  // 3. Warning toast branch when layout IS restored AND warnings exist (deprecated connector + valid layout)
  const depWithLayout = `a > b;;\n${withLayout.text.slice(markerIdx)}`;
  const scsLayoutWarn = decodeScsDocument(depWithLayout, 'dep.scs', true);
  assert.equal(scsLayoutWarn.hasLayout, true);
  assert.ok(scsLayoutWarn.warnings.length >= 1);
  assert.match(scsLayoutWarn.toastMessage, /Открыт dep\.scs \(раскладка восстановлена · предупреждений: \d+\)/);

  // 4. decodeSampleDocument('scs', ...) both clean and with warnings
  const scsSampleClean = decodeSampleDocument('scs', UTF_8.encode('a -> b;;\n'), 'demo.scs', true);
  assert.equal(scsSampleClean.warnings.length, 0);
  assert.equal(scsSampleClean.toastMessage, 'Импортирован demo.scs');

  const scsSampleWarn = decodeSampleDocument('scs', UTF_8.encode('a > b;;\n'), 'demo_dep.scs', true);
  assert.ok(scsSampleWarn.warnings.length >= 1);
  assert.match(scsSampleWarn.toastMessage, /Импортирован demo_dep\.scs \(предупреждений: \d+\)/);

  // 5. Warning toast branch in decodeGwfDocument and decodeSampleDocument('gwf', ...)
  const legacyFuzBytes = loadSample('test2.gwf');
  const gwfWithWarn = decodeGwfDocument(legacyFuzBytes, 'test2.gwf');
  assert.ok(gwfWithWarn.warnings.length >= 1);
  assert.match(gwfWithWarn.toastMessage, /Открыт test2\.gwf \(предупреждений: \d+\)/);

  const gwfSampleWarn = decodeSampleDocument('gwf', legacyFuzBytes, 'test2.gwf', true);
  assert.ok(gwfSampleWarn.warnings.length >= 1);
  assert.match(gwfSampleWarn.toastMessage, /Открыт test2\.gwf \(предупреждений: \d+\)/);
});

test('decodeScsDocument, decodeGwfDocument, and decodeDocumentBytes reject malformed inputs with typed errors', () => {
  assert.throws(
    () => decodeScsDocument('a -/> b;;\n', 'bad.scs', true),
    (err: unknown) => err instanceof ScsParseError && err.line === 1 && /unexpected|connector|-\/>/i.test(err.message),
  );

  assert.throws(
    () => decodeDocumentBytes(UTF_8.encode('a -> ;;'), 'broken.scs', true),
    (err: unknown) => err instanceof ScsParseError && err.line === 1 && err.message.length > 0,
  );

  assert.throws(
    () => decodeGwfDocument(UTF_8.encode('<not-gwf><unclosed>'), 'broken.gwf'),
    (err: unknown) => err instanceof GwfError && /xml|gwf|unclosed|parse/i.test(err.message),
  );

  assert.throws(
    () => decodeDocumentBytes(UTF_8.encode('<GWF version="9.9"></GWF>'), 'bad_ver.gwf', true),
    (err: unknown) => err instanceof GwfError && /staticSector|version|missing/i.test(err.message),
  );
});
