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
import { SvgCanvas2DContext } from '../src/rendering/svgContext.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { parseXml, xmlAttr, type XmlElement } from '../src/serialization/xml/xml.ts';
import { loadSample } from './helpers/samples.ts';

function assertNoTransformWithClipPath(svg: string): void {
  const { root } = parseXml(svg);
  const definedClipIds = new Set<string>();

  const collectDefs = (el: XmlElement): void => {
    if (el.name === 'clipPath') {
      const id = xmlAttr(el, 'id');
      assert.ok(id !== undefined && id.length > 0, '<clipPath> must have an id');
      assert.equal(xmlAttr(el, 'clipPathUnits'), 'userSpaceOnUse');
      definedClipIds.add(id);
    }
    for (const child of el.children) {
      collectDefs(child);
    }
  };
  collectDefs(root);

  const visit = (el: XmlElement): void => {
    const clipPath = xmlAttr(el, 'clip-path');
    const transform = xmlAttr(el, 'transform');
    assert.ok(
      !(clipPath !== undefined && transform !== undefined),
      `Element <${el.name}> must not combine clip-path="${clipPath}" and transform="${transform}"`,
    );
    if (clipPath !== undefined) {
      assert.equal(el.name, 'g', `Only <g> should carry clip-path, found <${el.name}>`);
      const match = /^url\(#([^)]+)\)$/.exec(clipPath);
      assert.ok(match !== null, `Unexpected clip-path format: ${clipPath}`);
      assert.ok(definedClipIds.has(match[1]!), `Undefined clipPath id referenced: ${match[1]}`);
    }
    for (const child of el.children) {
      visit(child);
    }
  };
  visit(root);
}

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
  assertNoTransformWithClipPath(light.svg);
  assertNoTransformWithClipPath(dark.svg);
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
  assertNoTransformWithClipPath(svg);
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
  assertNoTransformWithClipPath(svg);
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

test('SvgCanvas2DContext wraps clipped elements in untransformed groups across transforms and nested clips', () => {
  const ctx = new SvgCanvas2DContext();
  ctx.save();
  ctx.translate(200, 150);
  ctx.beginPath();
  ctx.arc(0, 0, 10, 0, Math.PI * 2);
  ctx.clip();

  ctx.beginPath();
  ctx.moveTo(-10, -10);
  ctx.lineTo(10, 10);
  ctx.stroke();

  ctx.save();
  ctx.rotate(-Math.PI / 4);
  ctx.beginPath();
  ctx.moveTo(-10, 0);
  ctx.lineTo(10, 0);
  ctx.stroke();

  ctx.beginPath();
  ctx.rect(-5, -5, 10, 10);
  ctx.clip();
  ctx.fillRect(-4, -4, 8, 8);
  ctx.restore();

  ctx.beginPath();
  ctx.moveTo(0, -10);
  ctx.lineTo(0, 10);
  ctx.stroke();
  ctx.restore();

  ctx.fillRect(0, 0, 20, 20);

  const svg = ctx.toSvgString(400, 300);
  assertNoTransformWithClipPath(svg);
  assert.ok(svg.includes('<g clip-path="url(#c1)"><g clip-path="url(#c2)"><rect '));
  assert.ok(svg.includes('\n  <rect x="0" y="0" width="20" height="20"'));

  const { root } = parseXml(svg);
  const topRects = root.children.filter((el) => el.name === 'rect');
  assert.equal(topRects.length, 1);
});

test('renderSceneToSvg wraps node inner marks and link text in untransformed clip groups', () => {
  const doc = createDocument();
  const baseX = 300;
  const baseY = 240;
  const semanticTypes = [
    ScType.ConstNodeNonRole.value,
    ScType.ConstNodeRole.value,
    ScType.ConstNodeClass.value,
    ScType.ConstNodeStructure.value,
    ScType.ConstNodeTuple.value,
    ScType.VarNodeClass.value,
  ];
  semanticTypes.forEach((scType, idx) => {
    createNode(doc, {
      scType,
      systemIdtf: `node_${idx}`,
      pos: { x: baseX + idx * 80, y: baseY },
    });
  });
  createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    pos: { x: baseX + 160, y: baseY + 120 },
    content: { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: 'Clip Check' },
  });

  const geom = buildSceneGeometry(doc);
  const { svg } = renderSceneToSvg(doc, geom);
  assertNoTransformWithClipPath(svg);

  const { root } = parseXml(svg);
  const clippedGroups = root.children.filter((el) => el.name === 'g' && xmlAttr(el, 'clip-path') !== undefined);
  assert.ok(clippedGroups.length >= semanticTypes.length + 1);
  assert.ok(clippedGroups.some((g) => g.children.some((c) => c.name === 'path')));
  assert.ok(clippedGroups.some((g) => g.children.some((c) => c.name === 'text' && c.text === 'Clip Check')));
});
