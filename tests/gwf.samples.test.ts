import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { busOfNode, byKind, validateDocument } from '../src/core/document.ts';
import type { ScgDocument, ScgElement } from '../src/core/model.ts';
import { projectDocumentSemantics } from '../src/core/ostisBoundary.ts';
import { ScType } from '../src/core/types.ts';
import { GWF_EXTRA_PREFIX } from '../src/serialization/gwf/format.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { writeGwf } from '../src/serialization/gwf/write.ts';
import { decodeXmlBytes } from '../src/serialization/text/encoding.ts';
import { stripInvalidXmlChars } from '../src/serialization/xml/xml.ts';
import { loadSample, resolveSamplePath, sampleNames } from './helpers/samples.ts';

const APP_SAMPLES_DIR = fileURLToPath(new URL('../src/app/samples/', import.meta.url));
const APP_GWF_FILES = [
  'kr_variant_100.gwf',
  'infosec_structural_specification.gwf',
  'infosec_set_theoretic_ontology.gwf',
] as const;

/** Object counts per sample, taken from the files themselves. */
const EXPECTED = {
  '_keynodes.gwf': { nodes: 30, pairs: 0, buses: 0 },
  'mercury.gwf': { nodes: 47, pairs: 54, buses: 5 },
  'sun_planets.gwf': { nodes: 11, pairs: 22, buses: 5 },
  'sun_system.gwf': { nodes: 9, pairs: 8, buses: 1 },
  'test1.gwf': { nodes: 124, pairs: 165, buses: 15 },
  'test2.gwf': { nodes: 62, pairs: 19, buses: 0 },
  'venus.gwf': { nodes: 55, pairs: 54, buses: 4 },
} as const;

function read(name: string): ScgDocument {
  return readGwf(loadSample(name)).document;
}

function allElements(document: ScgDocument): ScgElement[] {
  return [...document.elements.values()];
}

test('every real sample is read, with the object counts the files contain', () => {
  assert.deepEqual(sampleNames(), Object.keys(EXPECTED).sort());
  for (const name of sampleNames()) {
    const { document, warnings } = readGwf(loadSample(name));
    const expected = EXPECTED[name as keyof typeof EXPECTED];
    if (name === 'test2.gwf') {
      assert.equal(warnings.length, 2, name);
      assert.ok(
        warnings.every((w) => /Legacy GWF temporal fuzzy arc/.test(w)),
        name,
      );
    } else {
      assert.deepEqual(warnings, [], name);
    }
    assert.equal(document.gwf?.version, '1.6', name);
    assert.equal(document.gwf?.encoding, 'windows-1251', name);
    assert.deepEqual(
      [
        byKind(document, 'node').length,
        byKind(document, 'pair').length,
        byKind(document, 'bus').length,
        byKind(document, 'contour').length,
      ],
      [expected.nodes, expected.pairs, expected.buses, 0],
      name,
    );
    assert.equal(
      new Set(allElements(document).map((element) => element.id)).size,
      document.elements.size,
      `${name}: ids are unique`,
    );
  }
});

test('the samples are reference-clean, except test1.gwf which is a fragment saved from inside a contour', () => {
  for (const name of sampleNames()) {
    const issues = validateDocument(read(name));
    if (name !== 'test1.gwf') {
      assert.deepEqual(issues, [], name);
      continue;
    }
    // All 304 objects name contour 71050772 as their parent, but the contour itself was not
    // saved. KBE drops such a reference silently; KBE 2.0 keeps it and reports it instead.
    assert.equal(issues.length, 304);
    assert.ok(issues.every((issue) => issue.message === 'parent "71050772" does not exist'));
  }
});

test('the model interprets every attribute that real files contain', () => {
  // Any non-`gwf:*` key in `extra` would mean the reader met an attribute it does not know.
  for (const name of sampleNames()) {
    for (const element of allElements(read(name))) {
      const unknownKeys = Object.keys(element.extra ?? {}).filter((k) => !k.startsWith(GWF_EXTRA_PREFIX));
      assert.deepEqual(unknownKeys, [], `${name}: ${element.kind} ${element.id}`);
    }
  }
});

test('Cyrillic identifiers and coordinates survive windows-1251', () => {
  const document = read('sun_system.gwf');
  const phobos = byKind(document, 'node').find((node) => node.mainIdtfs['lang_ru'] === 'Фобос');
  assert.ok(phobos);
  assert.deepEqual(
    { scType: phobos.scType, pos: phobos.pos, shapeColor: phobos.shapeColor, parentId: phobos.parentId },
    {
      // GWF `node/const/predmet` is what KBE calls an abstract constant node (superclass in 0.10).
      scType: ScType.ConstNodeSuperclass.value,
      pos: { x: 207, y: 483 },
      shapeColor: 255,
      parentId: '0',
    },
  );
  assert.deepEqual(phobos.text, {
    left: 0,
    top: 0,
    right: 45,
    bottom: 25,
    color: 164,
    angle: 0,
    font: 'Times New Roman [Arial]',
    fontSize: 10,
  });
  assert.deepEqual(
    byKind(document, 'node').map((node) => node.mainIdtfs['lang_ru']),
    ['Фобос', 'Деймос', 'Марс', 'Луна', 'Земля', 'Венера', 'Меркурий', 'Солнце', 'Солнечная система'],
  );
});

test('arcs of a node with a bus start at the bus', () => {
  const document = read('sun_system.gwf');
  const owner = byKind(document, 'node').find((node) => node.mainIdtfs['lang_ru'] === 'Солнечная система');
  const bus = byKind(document, 'bus')[0];
  assert.ok(owner && bus);
  assert.equal(bus.ownerId, owner.id);
  assert.equal(busOfNode(document, owner.id), bus);
  assert.equal(bus.points.length, 2);

  const arcs = byKind(document, 'pair');
  assert.equal(arcs.length, 8);
  assert.ok(arcs.every((arc) => arc.beginId === bus.id && arc.scType === ScType.ConstPermPosArc.value));
  assert.ok(arcs.every((arc) => arc.points.length === 0));

  const idtfOf = new Map(byKind(document, 'node').map((node) => [node.id, node.mainIdtfs['lang_ru']]));
  assert.deepEqual(
    arcs.map((arc) => idtfOf.get(arc.endId)),
    ['Фобос', 'Деймос', 'Марс', 'Луна', 'Земля', 'Венера', 'Меркурий', 'Солнце'],
  );
});

test('content kinds are decoded: text verbatim, binary as whitespace-free base64', () => {
  const mercury = byKind(read('mercury.gwf'), 'node').filter((node) => node.content.kind !== 'empty');
  assert.equal(mercury.length, 8);
  assert.ok(mercury.every((node) => node.content.kind === 'string' && node.content.mimeType === 'content/term'));
  assert.ok(mercury.some((node) => node.content.data === '2439.7'));

  const test1 = byKind(read('test1.gwf'), 'node');
  const [image] = test1.filter((node) => node.content.kind === 'data');
  assert.ok(image);
  assert.equal(image.content.mimeType, 'image/jpeg');
  // The file stores the base64 in lines; a reader must glue the lines back together.
  assert.match(image.content.data, /^[A-Za-z0-9+/]+=*$/);
  assert.ok(image.content.data.startsWith('/9j/4AAQSkZJRg'));
  assert.ok(
    test1.some((node) => node.content.data.includes('<b><i>A, B, C</i></b>')),
    'rich text is kept as is',
  );
});

test('legacy type spellings are normalised onto OSTIS 0.10 ScType bitmasks', () => {
  const document = read('test2.gwf');
  const nodeTypes = new Set(byKind(document, 'node').map((node) => node.scType));
  assert.ok(nodeTypes.has(ScType.Node.value));
  assert.ok(nodeTypes.has(ScType.VarNode.value));
  assert.ok(nodeTypes.has(ScType.ConstNodeClass.value)); // written as node/const/atom
  assert.ok(nodeTypes.has(ScType.ConstNodeTuple.value)); // written as node/const/symmetry & asymmetry

  const pairTypes = new Set(byKind(document, 'pair').map((pair) => pair.scType));
  for (const scType of [
    ScType.MembershipArc.value,
    ScType.CommonEdge.value,
    ScType.CommonArc.value,
    ScType.ConstCommonEdge.value,
    ScType.VarCommonArc.value,
    ScType.ConstTempNegArc.value,
  ]) {
    assert.ok(pairTypes.has(scType), `0x${scType.toString(16)}`);
  }
});

test('all 7 legacy samples preserve semantic projection and connectivity across GWF round-trip', () => {
  for (const name of sampleNames()) {
    const doc = read(name);
    const projection = projectDocumentSemantics(doc);
    const projectedValues = [...projection.elements.values()];
    const semNodes = projectedValues.filter((e) => e.kind === 'node');
    const semPairs = projectedValues.filter((e) => e.kind === 'pair');
    assert.equal(semNodes.length, byKind(doc, 'node').length, `${name}: semantic node count`);
    assert.equal(semPairs.length, byKind(doc, 'pair').length, `${name}: semantic pair count`);
    assert.equal(projection.busOwnerByBusId.size, byKind(doc, 'bus').length, `${name}: bus owner mapping count`);

    // Every semantic pair endpoint resolves to a real semantic element (buses collapsed to owners)
    for (const pair of semPairs) {
      assert.ok(
        pair.beginId !== undefined && projection.elements.has(pair.beginId),
        `${name}: pair ${pair.id} beginId ${pair.beginId}`,
      );
      assert.ok(
        pair.endId !== undefined && projection.elements.has(pair.endId),
        `${name}: pair ${pair.id} endId ${pair.endId}`,
      );
    }

    // Round-trip through writeGwf/readGwf must preserve identical semantic projection
    const reread = readGwf(writeGwf(doc)).document;
    assert.deepEqual(projectDocumentSemantics(reread), projection, `${name}: round-trip semantic projection`);
  }
});

test('all 10 real .gwf files in the repository contain zero forbidden XML 1.0 characters and sample helper blocks path traversal', () => {
  const allSources: [string, Uint8Array][] = [
    ...sampleNames().map((name): [string, Uint8Array] => [`standards/gwf-samples/${name}`, loadSample(name)]),
    ...APP_GWF_FILES.map((name): [string, Uint8Array] => [
      `src/app/samples/${name}`,
      new Uint8Array(readFileSync(APP_SAMPLES_DIR + name)),
    ]),
  ];
  assert.equal(allSources.length, 10);
  for (const [label, bytes] of allSources) {
    const { text } = decodeXmlBytes(bytes);
    assert.equal(stripInvalidXmlChars(text), text, `${label}: must contain 0 invalid XML 1.0 characters`);
  }

  // Helper path traversal guard (H5-m4)
  assert.throws(
    () => resolveSamplePath('../package.json'),
    (error: unknown) => error instanceof Error && /escapes samples directory/.test(error.message),
  );
  assert.throws(
    () => resolveSamplePath(''),
    (error: unknown) => error instanceof Error && /escapes samples directory/.test(error.message),
  );
});
