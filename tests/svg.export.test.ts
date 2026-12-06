import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { ScType } from '../src/core/types.ts';
import { DARK_THEME, LIGHT_THEME } from '../src/rendering/alphabet.ts';
import { computeExportBounds, renderSceneToSvg } from '../src/rendering/exportSvg.ts';
import {
  IMAGE_CARD_HEIGHT,
  IMAGE_CARD_WIDTH,
  buildContentDataUrl,
  buildSceneGeometry,
  estimateLinkBox,
} from '../src/rendering/geometry.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { parseXml } from '../src/serialization/xml/xml.ts';
import { loadSample } from './helpers/samples.ts';

test('renderSceneToSvg produces valid XML SVG matching full scene, contours, buses, badges, and themes', () => {
  const doc = createDocument();
  const contour = createContour(doc, {
    systemIdtf: 'subj_test',
    points: [
      { x: 20, y: 20 },
      { x: 420, y: 20 },
      { x: 420, y: 240 },
      { x: 20, y: 240 },
    ],
  });
  const n1 = createNode(doc, {
    scType: ScType.ConstNodeClass.value,
    systemIdtf: 'concept_alpha_with_long_label',
    parentId: contour.id,
    pos: { x: 80, y: 90 },
  });
  const bus = createBus(doc, {
    ownerId: n1.id,
    parentId: contour.id,
    points: [
      { x: 80, y: 90 },
      { x: 80, y: 200 },
    ],
  });
  const n2 = createNode(doc, {
    scType: ScType.VarNodeLinkClass.value,
    parentId: contour.id,
    pos: { x: 280, y: 150 },
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
  });
  createPair(doc, {
    scType: ScType.ConstActualTempPosArc.value,
    beginId: bus.id,
    endId: n2.id,
    beginDot: 0.5,
    parentId: contour.id,
  });

  const geom = buildSceneGeometry(doc);
  const light = renderSceneToSvg(doc, geom, { theme: LIGHT_THEME });
  const dark = renderSceneToSvg(doc, geom, { theme: DARK_THEME });

  assert.ok(light.width > 400 && light.height > 240);
  assert.doesNotThrow(() => parseXml(light.svg));
  assert.doesNotThrow(() => parseXml(dark.svg));
  assert.ok(light.svg.includes('https://ostis.net'));
  assert.ok(light.svg.includes('concept_alpha_with_long_label'));
  assert.ok(light.svg.includes('>~</text>'));
  assert.ok(light.svg.includes('<clipPath'));
  assert.ok(light.svg.includes(LIGHT_THEME.background));
  assert.ok(dark.svg.includes(DARK_THEME.background));
  assert.ok(!light.svg.includes('NaN') && !light.svg.includes('undefined'));
});

test('renderSceneToSvg renders embedded image media cards and computeExportBounds excludes hiddenIds', () => {
  const doc = readGwf(loadSample('test1.gwf')).document;
  const geom = buildSceneGeometry(doc);
  const { svg, width, height } = renderSceneToSvg(doc, geom);
  assert.ok(width > 100 && height > 100);
  assert.doesNotThrow(() => parseXml(svg));
  assert.ok(svg.includes('<image href="data:image/jpeg;base64,'));

  // Hidden nodes far away do not inflate export bounds.
  const farDoc = createDocument();
  createNode(farDoc, { scType: ScType.ConstNode.value, systemIdtf: 'near_node', pos: { x: 100, y: 100 } });
  const farNode = createNode(farDoc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'hidden_far_node',
    pos: { x: 5000, y: 5000 },
  });
  const farGeom = buildSceneGeometry(farDoc);
  const fullBounds = computeExportBounds(farDoc, farGeom);
  const filteredBounds = computeExportBounds(farDoc, farGeom, { hiddenIds: new Set([farNode.id]) });
  assert.ok(fullBounds.maxX > 4900);
  assert.ok(filteredBounds.maxX < 500);
});

test('kr_variant_100_en.scs exports cleanly to valid SVG matching full GWF-parity scene', () => {
  const src = readFileSync(new URL('../src/app/samples/kr_variant_100_en.scs', import.meta.url), 'utf8');
  const { document, layoutRestoredIds } = readScs(src);
  layoutScgDocument(document, { pinnedIds: layoutRestoredIds });
  const geom = buildSceneGeometry(document);
  const { svg, width, height } = renderSceneToSvg(document, geom);
  assert.ok(width > 1500 && height > 1500);
  assert.doesNotThrow(() => parseXml(svg));
  assert.ok(svg.includes('Boeing 737-800'));
  assert.ok(svg.includes('1500 BYN'));
});

test('binary media helpers build data URLs and card boxes for images, audio, and files', () => {
  const doc = createDocument();
  const imgNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: 'image/png', fileName: 'diagram.png', visible: true, data: 'AAAA' },
  });
  const audioNode = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    content: { kind: 'data', mimeType: 'audio/mpeg', fileName: 'voice.mp3', visible: true, data: 'BBBB' },
  });
  const imgBox = estimateLinkBox(imgNode);
  assert.equal(imgBox.width, IMAGE_CARD_WIDTH);
  assert.equal(imgBox.height, IMAGE_CARD_HEIGHT);
  assert.equal(buildContentDataUrl(imgNode), 'data:image/png;base64,AAAA');

  const audioBox = estimateLinkBox(audioNode);
  assert.deepEqual(audioBox.lines, ['[audio] voice.mp3']);
});
