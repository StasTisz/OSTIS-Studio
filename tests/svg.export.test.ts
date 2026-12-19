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
  NODE_VAR_HALF,
  buildContentDataUrl,
  buildSceneGeometry,
  estimateLinkBox,
} from '../src/rendering/geometry.ts';
import { layoutScgDocument } from '../src/rendering/layout/index.ts';
import { SvgCanvas2DContext } from '../src/rendering/svgContext.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { readScs } from '../src/serialization/scs/read.ts';
import { parseXml, xmlAttr, type XmlElement } from '../src/serialization/xml/xml.ts';
import { loadSample, sampleNames } from './helpers/samples.ts';

function collectElements(root: XmlElement, predicate: (el: XmlElement) => boolean): XmlElement[] {
  const out: XmlElement[] = [];
  const visit = (el: XmlElement): void => {
    if (predicate(el)) out.push(el);
    for (const child of el.children) visit(child);
  };
  visit(root);
  return out;
}

function assertWellFormedXml10(svg: string, label = 'svg'): void {
  const maybeWellFormed = (svg as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    assert.equal(maybeWellFormed.call(svg), true, `${label}: String.prototype.isWellFormed() returned false`);
  }
  for (let i = 0; i < svg.length; i++) {
    const c = svg.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < svg.length ? svg.charCodeAt(i + 1) : 0;
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label}: lone high surrogate at index ${i}`);
      i++;
      continue;
    }
    assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `${label}: lone low surrogate at index ${i}`);
    const forbidden = c <= 0x08 || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f) || c === 0xfffe || c === 0xffff;
    assert.equal(forbidden, false, `${label}: forbidden XML 1.0 char 0x${c.toString(16)} at index ${i}`);
  }
}

function assertNoTransformWithClipPath(root: XmlElement): void {
  const definedClipIds = new Set<string>();
  for (const el of collectElements(root, (e) => e.name === 'clipPath')) {
    const id = xmlAttr(el, 'id');
    assert.ok(id !== undefined && id.length > 0, '<clipPath> must have an id');
    assert.equal(xmlAttr(el, 'clipPathUnits'), 'userSpaceOnUse');
    definedClipIds.add(id);
  }

  for (const el of collectElements(root, () => true)) {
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
  }
}

function assertStrictSvg(svg: string, label = 'svg'): XmlElement {
  assertWellFormedXml10(svg, label);
  const { root } = parseXml(svg);
  assert.equal(root.name, 'svg', `${label}: root must be <svg>`);
  const w = Number(xmlAttr(root, 'width'));
  const h = Number(xmlAttr(root, 'height'));
  assert.ok(Number.isFinite(w) && w >= 1, `${label}: invalid svg width=${xmlAttr(root, 'width')}`);
  assert.ok(Number.isFinite(h) && h >= 1, `${label}: invalid svg height=${xmlAttr(root, 'height')}`);
  const vb = (xmlAttr(root, 'viewBox') ?? '').split(/\s+/).map(Number);
  assert.equal(vb.length, 4, `${label}: viewBox must have 4 numbers`);
  for (const n of vb) assert.ok(Number.isFinite(n), `${label}: non-finite viewBox component`);
  assert.ok(vb[2]! >= 1 && vb[3]! >= 1, `${label}: non-positive viewBox extent`);

  assertNoTransformWithClipPath(root);

  const numericAttrs = [
    'x',
    'y',
    'width',
    'height',
    'stroke-width',
    'fill-opacity',
    'stroke-opacity',
    'opacity',
    'textLength',
  ];
  for (const el of collectElements(root, () => true)) {
    for (const attr of numericAttrs) {
      const val = xmlAttr(el, attr);
      if (val === undefined) continue;
      const num = Number(val);
      assert.ok(Number.isFinite(num), `${label}: <${el.name} ${attr}="${val}"> is non-finite`);
      if (attr === 'width' || attr === 'height') {
        assert.ok(num >= 0, `${label}: <${el.name} ${attr}="${val}"> must be >= 0`);
      }
    }
    for (const attr of ['d', 'transform', 'stroke-dasharray']) {
      const val = xmlAttr(el, attr);
      if (val === undefined) continue;
      assert.ok(!val.includes('NaN') && !val.includes('Infinity'), `${label}: <${el.name} ${attr}="${val}"> invalid`);
    }
  }
  return root;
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
  const lightRoot = assertStrictSvg(light.svg, 'light');
  const darkRoot = assertStrictSvg(dark.svg, 'dark');

  const lightTexts = collectElements(lightRoot, (e) => e.name === 'text').map((e) => e.text);
  assert.ok(lightTexts.includes('https://ostis.net'));
  assert.ok(lightTexts.includes('concept_alpha_with_long_label'));
  assert.ok(lightTexts.includes('~'));

  const lightClips = collectElements(lightRoot, (e) => e.name === 'clipPath');
  assert.ok(lightClips.length >= 2);
  const lightBg = lightRoot.children.find((e) => e.name === 'rect');
  const darkBg = darkRoot.children.find((e) => e.name === 'rect');
  assert.equal(xmlAttr(lightBg!, 'fill'), LIGHT_THEME.background);
  assert.equal(xmlAttr(darkBg!, 'fill'), DARK_THEME.background);
});

test('renderSceneToSvg renders embedded image media cards and computeExportBounds excludes hiddenIds', () => {
  const doc = readGwf(loadSample('test1.gwf')).document;
  const geom = buildSceneGeometry(doc);
  const { svg, width, height } = renderSceneToSvg(doc, geom);
  assert.ok(width > 100 && height > 100);
  const root = assertStrictSvg(svg, 'test1.gwf');
  const images = collectElements(root, (e) => e.name === 'image');
  assert.ok(images.some((img) => (xmlAttr(img, 'href') ?? '').startsWith('data:image/jpeg;base64,')));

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
  const root = assertStrictSvg(svg, 'kr_variant_100_en.scs');
  const texts = collectElements(root, (e) => e.name === 'text').map((e) => e.text);
  assert.ok(texts.includes('Boeing 737-800'));
  assert.ok(texts.includes('1500 BYN'));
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
  const root = assertStrictSvg(svg, 'nested-clips');
  assert.ok(svg.includes('<g clip-path="url(#c1)"><g clip-path="url(#c2)"><rect '));
  assert.ok(svg.includes('\n  <rect x="0" y="0" width="20" height="20"'));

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
  const root = assertStrictSvg(svg, 'node-clips');

  const clippedGroups = root.children.filter((el) => el.name === 'g' && xmlAttr(el, 'clip-path') !== undefined);
  assert.ok(clippedGroups.length >= semanticTypes.length + 1);
  assert.ok(clippedGroups.some((g) => g.children.some((c) => c.name === 'path')));
  assert.ok(clippedGroups.some((g) => g.children.some((c) => c.name === 'text' && c.text === 'Clip Check')));
});

test('RG-C3: XML 1.0 sanitization strips control chars, fixes lone surrogates, preserves emojis/Cyrillic, and blocks XSS', () => {
  const doc = createDocument();
  const xssNode = createNode(doc, {
    scType: ScType.ConstNode.value,
    pos: { x: 80, y: 80 },
    mainIdtfs: { lang_ru: 'Привет\x00Мир\x07\x1f<script>alert("x")</script>&\'\uFFFE\uFFFF' },
  });
  xssNode.text = { font: 'Arial\x00\n"Bold"', fontSize: 14 };
  createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    pos: { x: 260, y: 120 },
    content: {
      kind: 'string',
      mimeType: 'text/plain',
      fileName: '',
      visible: true,
      data: `A${'🚀'.repeat(20)}\r\n<img src=x onerror=1>\uD800lone\uDC00`,
    },
  });

  const geom = buildSceneGeometry(doc);
  const { svg } = renderSceneToSvg(doc, geom);
  const root = assertStrictSvg(svg, 'xss-control-surrogate');
  assert.equal(collectElements(root, (e) => e.name === 'script').length, 0);
  assert.equal(collectElements(root, (e) => e.name === 'img').length, 0);
  const texts = collectElements(root, (e) => e.name === 'text').map((e) => e.text);
  assert.ok(texts.some((t) => t.includes('ПриветМир<script>alert("x")</script>&\'')));
  assert.ok(texts.some((t) => t.includes('🚀')));
});

test('RG-C4, RG-M7, RG-M9, RG-m7: extreme viewBox/padding/fmt, empty doc, bad fontSize/measureLabelWidth, and zero-padding margins', () => {
  // Empty document exports valid 640x400 SVG with gridStyle lines/dots/none.
  const emptyDoc = createDocument();
  const emptyGeom = buildSceneGeometry(emptyDoc);
  for (const gridStyle of ['none', 'lines', 'dots'] as const) {
    const res = renderSceneToSvg(emptyDoc, emptyGeom, { gridStyle });
    assert.equal(res.width, 640);
    assert.equal(res.height, 400);
    assertStrictSvg(res.svg, `empty-${gridStyle}`);
  }

  // RG-C4: huge coordinates 1e306 & -1e308..1e308 must not leak Infinity/NaN.
  const doc306 = createDocument();
  createNode(doc306, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
  createNode(doc306, { scType: ScType.ConstNode.value, pos: { x: 1e306, y: 0 } });
  const svg306 = renderSceneToSvg(doc306, buildSceneGeometry(doc306));
  assertStrictSvg(svg306.svg, '1e306');

  const doc308 = createDocument();
  createNode(doc308, { scType: ScType.ConstNode.value, pos: { x: -1e308, y: 0 } });
  createNode(doc308, { scType: ScType.ConstNode.value, pos: { x: 1e308, y: 0 } });
  const svg308 = renderSceneToSvg(doc308, buildSceneGeometry(doc308));
  assert.ok(Number.isFinite(svg308.width) && svg308.width >= 1);
  assertStrictSvg(svg308.svg, '1e308');

  // RG-C4: fmt precision >= 1e12 preserves fractional precision without rounding to Infinity or drifting.
  const precCtx = new SvgCanvas2DContext();
  precCtx.fillRect(1e13 + 0.125, 0, 10, 10);
  const precSvg = precCtx.toSvgString(100, 100);
  const precRoot = assertStrictSvg(precSvg, 'fmt-1e13');
  assert.equal(xmlAttr(precRoot.children[0]!, 'x'), String(1e13 + 0.125));

  // RG-C4: invalid padding (NaN, -500) falls back to default 36 instead of NaN or collapsing scene to 1x1.
  const normDoc = createDocument();
  const n1 = createNode(normDoc, {
    scType: ScType.ConstNode.value,
    systemIdtf: 'alpha',
    pos: { x: 100, y: 100 },
  });
  n1.text = { fontSize: -10 };
  const n2 = createNode(normDoc, {
    scType: ScType.ConstNode.value,
    pos: { x: 300, y: 100 },
  });
  n2.text = { fontSize: Number.NaN };
  createPair(normDoc, { scType: ScType.ConstActualTempNegArc.value, beginId: n1.id, endId: n2.id });
  const normGeom = buildSceneGeometry(normDoc);

  const defSvg = renderSceneToSvg(normDoc, normGeom);
  const nanPadSvg = renderSceneToSvg(normDoc, normGeom, { padding: Number.NaN });
  const negPadSvg = renderSceneToSvg(normDoc, normGeom, { padding: -500 });
  assert.equal(nanPadSvg.width, defSvg.width);
  assert.equal(negPadSvg.width, defSvg.width);
  assertStrictSvg(nanPadSvg.svg, 'nan-pad');
  assertStrictSvg(negPadSvg.svg, 'neg-pad');

  // RG-M9: measureLabelWidth returning NaN / Infinity / -50 falls back to estimate instead of dropping label bounds.
  const bNormal = computeExportBounds(normDoc, normGeom, { padding: 0 });
  const bNan = computeExportBounds(normDoc, normGeom, { padding: 0, measureLabelWidth: () => Number.NaN });
  const bNeg = computeExportBounds(normDoc, normGeom, { padding: 0, measureLabelWidth: () => -50 });
  assert.deepEqual(bNan, bNormal);
  assert.deepEqual(bNeg, bNormal);

  // RG-m7: padding: 0 covers badge/tick extent on pairs and VarNode uses NODE_VAR_HALF (+1 stroke).
  const varDoc = createDocument();
  createNode(varDoc, { scType: ScType.VarNode.value, pos: { x: 50, y: 50 } });
  const varBounds = computeExportBounds(varDoc, buildSceneGeometry(varDoc), { padding: 0 });
  assert.deepEqual(varBounds, {
    minX: 50 - NODE_VAR_HALF - 1,
    minY: 50 - NODE_VAR_HALF - 1,
    maxX: 50 + NODE_VAR_HALF + 1,
    maxY: 50 + NODE_VAR_HALF + 1,
  });

  const pairOnlyDoc = createDocument();
  const pa = createNode(pairOnlyDoc, { scType: ScType.Node.value, pos: { x: 0, y: 0 } });
  const pb = createNode(pairOnlyDoc, { scType: ScType.Node.value, pos: { x: 200, y: 0 } });
  createPair(pairOnlyDoc, { scType: ScType.ConstActualTempNegArc.value, beginId: pa.id, endId: pb.id });
  const pairBounds = computeExportBounds(pairOnlyDoc, buildSceneGeometry(pairOnlyDoc), { padding: 0 });
  // Node.value radius is 4, while badge radius is 6.5 + 0.6 = 7.1 -> maxY must be >= 7 (not 4!).
  assert.ok(pairBounds.maxY >= 7 && pairBounds.minY <= -7, `badge clipped at padding=0: ${JSON.stringify(pairBounds)}`);

  // Diagonal pair with badge + thick bus at padding: 0 stay enclosed.
  const diagDoc = createDocument();
  const da = createNode(diagDoc, { scType: ScType.Node.value, pos: { x: 0, y: 0 } });
  const db = createNode(diagDoc, { scType: ScType.Node.value, pos: { x: 120, y: 120 } });
  createBus(diagDoc, {
    ownerId: da.id,
    points: [
      { x: 0, y: 0 },
      { x: 0, y: 90 },
    ],
  });
  createPair(diagDoc, { scType: ScType.FuzArc.value, beginId: da.id, endId: db.id });
  const diagBounds = computeExportBounds(diagDoc, buildSceneGeometry(diagDoc), { padding: 0 });
  assert.ok(diagBounds.minX <= -4 && diagBounds.maxX >= 124 && diagBounds.maxY >= 124);
});

test('RG-M5, RG-m6, RG-m8: SvgCanvas2DContext Canvas 2D parity (rects, arcs, maxWidth, dashes, CTM, font, setters, drawDataImage)', () => {
  const ctx = new SvgCanvas2DContext();

  // 1. Negative width/height rects normalize to positive SVG rect dimensions.
  ctx.fillRect(100, 100, -50, -30);
  ctx.strokeRect(200, 150, -40, -20);

  // 2. HTML5 arc normalization:
  // (a) arc(50,50,10, 3*PI, 0, false) -> semicircle (1 A command, largeArc=0, sweep=1), NOT full circle (2 A cmds).
  ctx.beginPath();
  ctx.arc(50, 50, 10, Math.PI * 3, 0, false);
  ctx.stroke();

  // (b) arc(50,50,10, 0, 2*PI, true) -> 0-length arc (0 A commands!), NOT full circle!
  ctx.beginPath();
  ctx.arc(50, 50, 10, 0, Math.PI * 2, true);
  ctx.stroke();

  // (c) arc(50,50,10, 2*PI, 0, true) -> full circle counterclockwise (2 A commands, sweep=0).
  ctx.beginPath();
  ctx.arc(50, 50, 10, Math.PI * 2, 0, true);
  ctx.stroke();

  // (d) arc with NaN / negative radius -> ignored.
  ctx.beginPath();
  ctx.arc(50, 50, 10, Number.NaN, 1);
  ctx.arc(50, 50, -5, 0, Math.PI);
  ctx.stroke();

  // 3. fillText with maxWidth emits textLength when overflowing.
  ctx.font = 'italic 600 18px Arial\nBold';
  ctx.fillText('VeryLongOverflowingText', 10, 20, 30);

  // 4. Invalid setLineDash / transforms / lineWidth / globalAlpha are ignored per HTML5 spec.
  ctx.setLineDash([4, 2]);
  ctx.setLineDash([-5, Number.NaN]);
  ctx.lineWidth = 3;
  ctx.lineWidth = -2;
  ctx.lineWidth = Number.NaN;
  ctx.globalAlpha = 0.5;
  ctx.globalAlpha = 2;
  ctx.globalAlpha = -0.5;
  ctx.globalAlpha = Number.NaN;
  ctx.setTransform(1, 0, 0, 1, 10, 20);
  ctx.setTransform(Number.NaN, 0, 0, 1, 0, 0);
  ctx.translate(Infinity, 0);
  ctx.rotate(Number.NaN);
  ctx.scale(Infinity, 1);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(10, 10);
  ctx.stroke();

  // 5. RG-m8: drawDataImage accepts data:image/* and rejects external / non-image URIs.
  assert.equal(ctx.drawDataImage('https://evil.example/x.png', 0, 0, 10, 10), false);
  assert.equal(ctx.drawDataImage('javascript:alert(1)', 0, 0, 10, 10), false);
  assert.equal(ctx.drawDataImage('data:text/html;base64,AAAA', 0, 0, 10, 10), false);
  assert.equal(ctx.drawDataImage('data:image/png;base64,AAAA', 5, 6, 20, 15), true);

  // 6. measureText fallback works on parsed font size.
  assert.ok(ctx.measureText('abcd').width > 0);

  // 7. Chained arcs within one subpath, 2PI ± 1e-7 boundaries, overflow guards, normal/line-height font, maxWidth=Infinity.
  const advCtx = new SvgCanvas2DContext((text) => text.length * 10);
  advCtx.beginPath();
  advCtx.moveTo(0, 0);
  advCtx.arc(50, 50, 10, 0, Math.PI, true);
  advCtx.arc(80, 50, 10, Math.PI, 0, false);
  advCtx.closePath();
  advCtx.stroke();

  advCtx.beginPath();
  advCtx.arc(20, 20, 10, 0, Math.PI * 2 - 1e-7, false);
  advCtx.stroke();

  // Overflowing rect/fillRect/arc coordinates must be dropped instead of warping to (0, 0).
  advCtx.fillRect(-1e308, 0, -1e308, 10);
  advCtx.beginPath();
  advCtx.rect(1e308, 0, 1e308, 10);
  advCtx.arc(1e308, 0, 1e308, 0, Math.PI);
  advCtx.stroke();

  // Font shorthands with normal / line-height / reversed weight-style; maxWidth=Infinity renders without textLength;
  // control chars do not inflate measureText or emit empty <text>.
  advCtx.save();
  advCtx.translate(15, 25);
  advCtx.font = 'normal 16px Georgia';
  advCtx.fillText('Unbounded', 0, 0, Infinity);
  advCtx.font = 'bold 14px/1.5 Arial';
  advCtx.fillText('\x00\x01\x02\x03\x04\x05\x06\x07A', 0, 20, 15);
  advCtx.font = '600 italic 18px Times';
  advCtx.fillText('Squeezed', 0, 40, 20);
  advCtx.fillText('\x00\x07', 0, 60);
  advCtx.restore();

  const advRoot = assertStrictSvg(advCtx.toSvgString(200, 150), 'canvas-parity-advanced');
  assert.equal(collectElements(advRoot, (e) => e.name === 'rect').length, 0);
  const advPaths = collectElements(advRoot, (e) => e.name === 'path');
  assert.equal(advPaths.length, 2);
  assert.ok(xmlAttr(advPaths[0]!, 'd')!.startsWith('M0 0 L60 50 A10 10 0 0 0 40 50 L70 50 A10 10 0 0 1 90 50 Z'));
  assert.equal(xmlAttr(advPaths[1]!, 'd')!.match(/A/g)?.length, 2);

  const advTexts = collectElements(advRoot, (e) => e.name === 'text');
  assert.equal(advTexts.length, 3);
  assert.equal(advTexts[0]!.text, 'Unbounded');
  assert.equal(xmlAttr(advTexts[0]!, 'font-family'), 'Georgia');
  assert.equal(xmlAttr(advTexts[0]!, 'font-size'), '16px');
  assert.equal(xmlAttr(advTexts[0]!, 'textLength'), undefined);
  assert.equal(advTexts[1]!.text, 'A');
  assert.equal(xmlAttr(advTexts[1]!, 'font-weight'), 'bold');
  assert.equal(xmlAttr(advTexts[1]!, 'font-size'), '14px');
  assert.equal(xmlAttr(advTexts[1]!, 'textLength'), undefined);
  assert.equal(advTexts[2]!.text, 'Squeezed');
  assert.equal(xmlAttr(advTexts[2]!, 'font-style'), 'italic');
  assert.equal(xmlAttr(advTexts[2]!, 'font-weight'), '600');
  assert.equal(xmlAttr(advTexts[2]!, 'textLength'), '20');
  assert.equal(xmlAttr(advTexts[2]!, 'transform'), 'matrix(1 0 0 1 15 25)');

  const svg = ctx.toSvgString(300, 200);
  const root = assertStrictSvg(svg, 'canvas-parity');

  const rects = collectElements(root, (e) => e.name === 'rect');
  assert.equal(rects.length, 2);
  assert.equal(xmlAttr(rects[0]!, 'x'), '50');
  assert.equal(xmlAttr(rects[0]!, 'y'), '70');
  assert.equal(xmlAttr(rects[0]!, 'width'), '50');
  assert.equal(xmlAttr(rects[0]!, 'height'), '30');
  assert.equal(xmlAttr(rects[1]!, 'x'), '160');
  assert.equal(xmlAttr(rects[1]!, 'width'), '40');

  const paths = collectElements(root, (e) => e.name === 'path');
  assert.equal(paths.length, 4);
  // (a) Semicircle: exactly 1 'A' command, largeArc=0, sweep=1.
  const semiD = xmlAttr(paths[0]!, 'd')!;
  assert.equal(semiD.match(/A/g)?.length, 1, `expected semicircle, got ${semiD}`);
  assert.ok(semiD.includes('A10 10 0 0 1 '), `expected largeArc=0 sweep=1, got ${semiD}`);
  // (b) ccw 0->2PI: 0 'A' commands (0-length arc).
  const zeroD = xmlAttr(paths[1]!, 'd')!;
  assert.equal(zeroD.match(/A/g)?.length ?? 0, 0, `expected 0-length arc for ccw 0->2PI, got ${zeroD}`);
  // (c) ccw 2PI->0: 2 'A' commands (full circle, sweep=0).
  const fullCcwD = xmlAttr(paths[2]!, 'd')!;
  assert.equal(fullCcwD.match(/A/g)?.length, 2, `expected full ccw circle, got ${fullCcwD}`);
  assert.ok(fullCcwD.includes('A10 10 0 0 0 '), `expected sweep=0, got ${fullCcwD}`);
  // (d) State preservation after invalid setters/CTM.
  assert.equal(xmlAttr(paths[3]!, 'stroke-dasharray'), '4 2');
  assert.equal(xmlAttr(paths[3]!, 'stroke-width'), '3');
  assert.equal(xmlAttr(paths[3]!, 'stroke-opacity'), '0.5');
  assert.equal(xmlAttr(paths[3]!, 'transform'), 'matrix(1 0 0 1 10 20)');

  // Text font with newline & maxWidth textLength.
  const textEl = collectElements(root, (e) => e.name === 'text')[0]!;
  assert.equal(xmlAttr(textEl, 'font-style'), 'italic');
  assert.equal(xmlAttr(textEl, 'font-weight'), '600');
  assert.equal(xmlAttr(textEl, 'font-size'), '18px');
  assert.equal(xmlAttr(textEl, 'font-family'), 'Arial Bold');
  assert.equal(xmlAttr(textEl, 'textLength'), '30');

  // Exactly 1 valid <image>.
  const images = collectElements(root, (e) => e.name === 'image');
  assert.equal(images.length, 1);
  assert.equal(xmlAttr(images[0]!, 'href'), 'data:image/png;base64,AAAA');
});

test('all 14 valid repository samples (.gwf and .scs) export to strictly valid XML 1.0 SVG', () => {
  const gwfSamples = sampleNames();
  assert.equal(gwfSamples.length, 7);
  for (const name of gwfSamples) {
    const { document } = readGwf(loadSample(name));
    const { svg, width, height } = renderSceneToSvg(document, buildSceneGeometry(document));
    assert.ok(width > 100 && height > 100, name);
    assertStrictSvg(svg, `standards/gwf-samples/${name}`);
  }

  const appSamples = [
    { file: 'kr_variant_100.gwf', format: 'gwf' as const },
    { file: 'kr_variant_100.scs', format: 'scs' as const },
    { file: 'kr_variant_100_en.scs', format: 'scs' as const },
    { file: 'infosec_structural_specification.gwf', format: 'gwf' as const },
    { file: 'infosec_set_theoretic_ontology.gwf', format: 'gwf' as const },
    { file: 'infosec_kb.scs', format: 'scs' as const },
    { file: 'infosec_templates.scs', format: 'scs' as const },
  ];
  assert.equal(appSamples.length, 7);
  for (const sample of appSamples) {
    const url = new URL(`../src/app/samples/${sample.file}`, import.meta.url);
    const doc =
      sample.format === 'gwf'
        ? readGwf(new Uint8Array(readFileSync(url))).document
        : (() => {
            const parsed = readScs(readFileSync(url, 'utf8'));
            layoutScgDocument(parsed.document, { pinnedIds: parsed.layoutRestoredIds });
            return parsed.document;
          })();
    const { svg, width, height } = renderSceneToSvg(doc, buildSceneGeometry(doc));
    assert.ok(width > 100 && height > 100, sample.file);
    assertStrictSvg(svg, `src/app/samples/${sample.file}`);
  }
});
