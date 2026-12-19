import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType } from '../src/core/types.ts';
import {
  drawBus,
  drawContour,
  drawLabel,
  drawNode,
  drawPair,
  drawPairPolyline,
  resolveElementColor,
} from '../src/rendering/alphabet.ts';
import type { Canvas2DContext, CanvasTextMetricsLike } from '../src/rendering/canvas.ts';
import { buildSceneGeometry, estimateLinkBox } from '../src/rendering/geometry.ts';
import { DARK_THEME, LIGHT_THEME, labelAnchorForElement, renderScene } from '../src/rendering/renderer.ts';
import { createViewport, fitBounds } from '../src/rendering/viewport.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import { loadSample, sampleNames } from './helpers/samples.ts';

class MockCanvas2DContext implements Canvas2DContext {
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  lineCap: 'butt' | 'round' | 'square' = 'butt';
  lineJoin: 'bevel' | 'round' | 'miter' = 'miter';
  font = '12px sans-serif';
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end' = 'left';
  textBaseline: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom' = 'alphabetic';
  globalAlpha = 1;

  readonly ops: string[] = [];
  readonly strokeAlphas: number[] = [];
  readonly strokeDashes: (readonly number[])[] = [];
  readonly rotations: number[] = [];
  readonly fillRects: { x: number; y: number; w: number; h: number; fillStyle: string }[] = [];
  readonly texts: string[] = [];
  readonly dataImages: string[] = [];
  private readonly alphaStack: number[] = [];
  private readonly dashStack: number[][] = [];
  private currentDash: number[] = [];
  saveDepth = 0;

  private checkFinite(label: string, ...nums: number[]): void {
    for (const n of nums) {
      assert.ok(Number.isFinite(n), `${label} received non-finite number: ${n}`);
    }
  }

  save(): void {
    this.saveDepth++;
    this.alphaStack.push(this.globalAlpha);
    this.dashStack.push([...this.currentDash]);
    this.ops.push('save');
  }
  restore(): void {
    assert.ok(this.saveDepth > 0, 'restore() called more times than save()');
    this.saveDepth--;
    const prev = this.alphaStack.pop();
    if (prev !== undefined) this.globalAlpha = prev;
    const prevDash = this.dashStack.pop();
    if (prevDash !== undefined) this.currentDash = prevDash;
    this.ops.push('restore');
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.checkFinite('setTransform', a, b, c, d, e, f);
    this.ops.push('setTransform');
  }
  translate(x: number, y: number): void {
    this.checkFinite('translate', x, y);
    this.ops.push('translate');
  }
  rotate(angle: number): void {
    this.checkFinite('rotate', angle);
    this.rotations.push(angle);
    this.ops.push('rotate');
  }
  scale(x: number, y: number): void {
    this.checkFinite('scale', x, y);
    this.ops.push('scale');
  }
  beginPath(): void {
    this.ops.push('beginPath');
  }
  closePath(): void {
    this.ops.push('closePath');
  }
  moveTo(x: number, y: number): void {
    this.checkFinite('moveTo', x, y);
    this.ops.push('moveTo');
  }
  lineTo(x: number, y: number): void {
    this.checkFinite('lineTo', x, y);
    this.ops.push('lineTo');
  }
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.checkFinite('quadraticCurveTo', cpx, cpy, x, y);
    this.ops.push('quadraticCurveTo');
  }
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void {
    this.checkFinite('arc', x, y, radius, startAngle, endAngle);
    assert.ok(radius >= 0, `arc received negative radius: ${radius}`);
    this.ops.push('arc');
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('rect', x, y, w, h);
    this.ops.push('rect');
  }
  clip(): void {
    this.ops.push('clip');
  }
  stroke(): void {
    this.checkFinite('stroke.lineWidth', this.lineWidth);
    assert.ok(this.lineWidth > 0, `stroke lineWidth must be > 0, got ${this.lineWidth}`);
    assert.ok(this.globalAlpha >= 0 && this.globalAlpha <= 1, `globalAlpha out of range: ${this.globalAlpha}`);
    this.strokeAlphas.push(this.globalAlpha);
    this.strokeDashes.push([...this.currentDash]);
    this.ops.push('stroke');
  }
  fill(): void {
    assert.ok(this.globalAlpha >= 0 && this.globalAlpha <= 1, `globalAlpha out of range: ${this.globalAlpha}`);
    this.ops.push('fill');
  }
  setLineDash(segments: number[]): void {
    this.checkFinite('setLineDash', ...segments);
    for (const s of segments) assert.ok(s >= 0, `negative dash segment: ${s}`);
    this.currentDash = [...segments];
    this.ops.push('setLineDash');
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('clearRect', x, y, w, h);
    assert.ok(w >= 0 && h >= 0, `clearRect negative size: ${w}x${h}`);
    this.ops.push('clearRect');
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('fillRect', x, y, w, h);
    assert.ok(w >= 0 && h >= 0, `fillRect negative size: ${w}x${h}`);
    this.fillRects.push({ x, y, w, h, fillStyle: this.fillStyle });
    this.ops.push('fillRect');
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('strokeRect', x, y, w, h);
    assert.ok(w >= 0 && h >= 0, `strokeRect negative size: ${w}x${h}`);
    assert.ok(this.lineWidth > 0, `strokeRect lineWidth must be > 0, got ${this.lineWidth}`);
    this.ops.push('strokeRect');
  }
  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.checkFinite('fillText', x, y);
    if (maxWidth !== undefined) this.checkFinite('fillText.maxWidth', maxWidth);
    assert.equal(typeof text, 'string');
    this.texts.push(text);
    this.ops.push(`fillText:${text}`);
  }
  measureText(text: string): CanvasTextMetricsLike {
    return { width: text.length * 7 };
  }
  drawDataImage(dataUrl: string, x: number, y: number, w: number, h: number): boolean {
    this.checkFinite('drawDataImage', x, y, w, h);
    this.dataImages.push(dataUrl);
    this.ops.push(`drawDataImage:${dataUrl}`);
    return true;
  }
}

const ALL_SC_TYPE_SINGLETONS = Object.entries(ScType).filter(
  (entry): entry is [string, ScType] => entry[1] instanceof ScType,
);
const ALL_30_NODE_TYPES = ALL_SC_TYPE_SINGLETONS.filter(([, t]) => t.isNode());
const ALL_60_CONNECTOR_TYPES = ALL_SC_TYPE_SINGLETONS.filter(([, t]) => t.isConnector());

test('renderScene renders canonical node/pair palettes, links, bus, contours, and overlays with balanced save/restore', () => {
  const doc = createDocument();
  const outer = createContour(doc, {
    points: [
      { x: -40, y: -40 },
      { x: 900, y: -40 },
      { x: 900, y: 500 },
      { x: -40, y: 500 },
    ],
    mainIdtfs: { lang_en: 'Outer contour' },
  });

  const allNodeTypes = [...CANONICAL_NODE_TYPES_010, ScType.ConstNodeMaterial.value, ScType.VarNodeMaterial.value];
  const nodes = allNodeTypes.map((scType, i) =>
    createNode(doc, {
      scType,
      systemIdtf: `n_${i}`,
      pos: { x: (i % 6) * 140, y: Math.floor(i / 6) * 120 },
      parentId: outer.id,
    }),
  );
  const linkNode = createNode(doc, {
    scType: ScType.VarNodeLinkClass.value,
    pos: { x: 750, y: 320 },
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'Hello SCg link\nLine 2' },
  });
  const bus = createBus(doc, {
    ownerId: nodes[1]!.id,
    points: [
      { x: 140, y: 0 },
      { x: 140, y: 80 },
      { x: 220, y: 80 },
    ],
  });

  CANONICAL_PAIR_TYPES_010.forEach((scType, i) => {
    const target = nodes[(i + 1) % nodes.length]!;
    createPair(doc, {
      scType,
      beginId: i === 0 ? bus.id : nodes[0]!.id,
      endId: target.id,
      beginDot: i === 0 ? 1.5 : 0,
      points: i % 2 === 0 ? [{ x: 120, y: 40 + i * 3 }] : [],
    });
  });

  const geom = buildSceneGeometry(doc);
  const vp = createViewport({ panX: 50, panY: 50, zoom: 1 });

  for (const theme of [LIGHT_THEME, DARK_THEME]) {
    const ctx = new MockCanvas2DContext();
    renderScene(
      ctx,
      doc,
      geom,
      vp,
      { width: 1200, height: 800, pixelRatio: 2 },
      {
        theme,
        overlay: {
          selectedIds: new Set([nodes[0]!.id, outer.id, bus.id]),
          hoveredId: linkNode.id,
          snapTarget: { elementId: nodes[1]!.id, kind: 'node', distance: 0, dot: 0, point: nodes[1]!.pos },
          pairPreview: {
            scType: ScType.ConstPermPosArc.value,
            points: [
              { x: 0, y: 0 },
              { x: 100, y: 50 },
            ],
          },
          strokePreview: {
            points: [
              { x: 10, y: 10 },
              { x: 40, y: 30 },
              { x: 80, y: 20 },
            ],
            closed: true,
          },
        },
      },
    );
    assert.equal(ctx.saveDepth, 0, 'save()/restore() must be balanced');
    assert.equal(ctx.fillRects[0]?.fillStyle, theme.background);
    assert.ok(ctx.texts.includes('Outer contour'));
    assert.ok(ctx.texts.includes('Hello SCg link'));
    assert.ok(ctx.texts.includes('Line 2'));
    for (let i = 0; i < nodes.length; i++) {
      assert.ok(ctx.texts.includes(`n_${i}`), `missing label for n_${i}`);
    }
    assert.ok(ctx.ops.includes('quadraticCurveTo'));
    assert.ok(ctx.ops.filter((op) => op === 'clip').length >= allNodeTypes.length);
  }
});

test('renderScene renders every real GWF sample with balanced save/restore and semantic coverage', () => {
  for (const name of sampleNames()) {
    const { document } = readGwf(loadSample(name));
    const geom = buildSceneGeometry(document);
    const vp = fitBounds(geom.bounds, 1280, 800);
    const ctx = new MockCanvas2DContext();
    renderScene(ctx, document, geom, vp, { width: 1280, height: 800, pixelRatio: 2 });
    assert.equal(ctx.saveDepth, 0, `${name}: unbalanced save/restore`);
    assert.equal(ctx.fillRects[0]?.fillStyle, LIGHT_THEME.background, name);
    const nodeCount = [...document.elements.values()].filter((e) => e.kind === 'node').length;
    const strokeCount = ctx.ops.filter((op) => op === 'stroke').length;
    assert.ok(strokeCount >= nodeCount, `${name}: expected at least ${nodeCount} strokes, got ${strokeCount}`);
    if (name === 'test1.gwf') {
      assert.ok(
        ctx.dataImages.some((url) => url.startsWith('data:image/jpeg;base64,')),
        'test1.gwf should invoke drawDataImage for embedded JPEG',
      );
    }
  }
});

test('drawPairPolyline renders center badges for actual (~), inactual (%), and partial (?) arcs', () => {
  const mkDoc = (scType: number) => {
    const doc = createDocument();
    const a = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 0, y: 0 } });
    const b = createNode(doc, { scType: ScType.ConstNode.value, pos: { x: 200, y: 0 } });
    createPair(doc, { scType, beginId: a.id, endId: b.id });
    return doc;
  };

  const renderOps = (scType: number): string[] => {
    const doc = mkDoc(scType);
    const ctx = new MockCanvas2DContext();
    renderScene(ctx, doc, buildSceneGeometry(doc), createViewport(), {
      width: 400,
      height: 200,
      pixelRatio: 1,
    });
    assert.equal(ctx.saveDepth, 0);
    return ctx.ops;
  };

  assert.ok(renderOps(ScType.ConstActualTempPosArc.value).includes('fillText:~'));
  assert.ok(renderOps(ScType.VarActualTempNegArc.value).includes('fillText:~'));
  assert.ok(renderOps(ScType.ConstInactualTempPosArc.value).includes('fillText:%'));
  assert.ok(renderOps(ScType.VarInactualTempNegArc.value).includes('fillText:%'));
  assert.ok(renderOps(ScType.MembershipArc.value).includes('fillText:?'));

  for (const classical of [ScType.ConstPermPosArc.value, ScType.ConstCommonArc.value, ScType.ConstTempPosArc.value]) {
    const ops = renderOps(classical);
    assert.ok(!ops.includes('fillText:~') && !ops.includes('fillText:%') && !ops.includes('fillText:?'));
  }
});

test('renderScene renders url and sc_link_class cards cleanly in light & dark themes', () => {
  const doc = createDocument();
  createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    pos: { x: 100, y: 100 },
    content: { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: 'https://ostis.net' },
  });
  createNode(doc, {
    scType: ScType.ConstNodeLinkClass.value,
    pos: { x: 300, y: 100 },
    content: { kind: 'string', mimeType: 'content/term', fileName: '', visible: true, data: 'Link class' },
  });

  const geom = buildSceneGeometry(doc);
  const vp = createViewport();
  for (const theme of [LIGHT_THEME, DARK_THEME]) {
    const ctx = new MockCanvas2DContext();
    renderScene(ctx, doc, geom, vp, { width: 500, height: 250, pixelRatio: 1 }, { theme });
    assert.equal(ctx.saveDepth, 0);
    assert.ok(ctx.texts.includes('https://ostis.net'));
    assert.ok(ctx.texts.includes('Link class'));
  }
});

test('renderScene dims inner mark opacity for prefix-inferred inferredScType nodes vs explicit scType', () => {
  const renderAlphas = (inferredScType?: number): number[] => {
    const doc = createDocument();
    createNode(doc, {
      scType: inferredScType !== undefined ? ScType.ConstNode.value : ScType.ConstNodeNonRole.value,
      ...(inferredScType !== undefined ? { inferredScType } : {}),
      pos: { x: 100, y: 100 },
    });
    const ctx = new MockCanvas2DContext();
    renderScene(ctx, doc, buildSceneGeometry(doc), createViewport(), { width: 300, height: 200, pixelRatio: 1 });
    assert.equal(ctx.saveDepth, 0);
    return ctx.strokeAlphas;
  };

  const explicitAlphas = renderAlphas(undefined);
  const inferredAlphas = renderAlphas(ScType.ConstNodeNonRole.value);
  assert.ok(explicitAlphas.every((alpha) => alpha === 1));
  assert.ok(inferredAlphas.some((alpha) => alpha < 0.5));
});

test('RG-M3 & RG-M8: all 60 OSTIS 0.10 connectors and 30 node types render cleanly with distinct FuzArc/TempArc/Connector glyphs', () => {
  assert.equal(ALL_30_NODE_TYPES.length, 30);
  assert.equal(ALL_60_CONNECTOR_TYPES.length, 60);

  for (const [name, scType] of ALL_30_NODE_TYPES) {
    const doc = createDocument();
    const node = createNode(doc, { scType: scType.value, pos: { x: 100, y: 100 } });
    const ctx = new MockCanvas2DContext();
    drawNode(ctx, node, undefined, LIGHT_THEME);
    assert.equal(ctx.saveDepth, 0, `${name}: unbalanced save/restore`);
    assert.ok(ctx.ops.includes('fill'), `${name}: expected fill op`);
  }

  const line = [
    { x: 0, y: 0 },
    { x: 200, y: 0 },
  ];
  const renderConnector = (scType: ScType) => {
    const ctx = new MockCanvas2DContext();
    drawPairPolyline(ctx, scType.value, line, LIGHT_THEME.defaultStroke, LIGHT_THEME);
    assert.equal(ctx.saveDepth, 0, `unbalanced save/restore for 0x${scType.value.toString(16)}`);
    assert.ok(ctx.ops.includes('stroke'));
    return ctx;
  };

  for (const [, scType] of ALL_60_CONNECTOR_TYPES) {
    renderConnector(scType);
  }

  // RG-M3: FuzArc (?/>) must have `?` badge, unlike classical ConstFuzArc (/>) and VarFuzArc (_/>).
  const fuzArc = renderConnector(ScType.FuzArc);
  const constFuzArc = renderConnector(ScType.ConstFuzArc);
  const varFuzArc = renderConnector(ScType.VarFuzArc);
  assert.ok(fuzArc.texts.includes('?'), 'FuzArc (?/>) must render ? badge');
  assert.equal(constFuzArc.texts.includes('?'), false, 'ConstFuzArc (/>) must stay classical without badge');
  assert.equal(varFuzArc.texts.includes('?'), false, 'VarFuzArc (_/>) must stay classical without badge');

  // RG-M3: TempArc (?..?>) must retain temporal dash [2, 3], unlike PermArc (?-?>) / MembershipArc (?.?>),
  // AND retain the undef/undef [4, 4] mark so it stays distinct from TempPosArc (?..>).
  const tempArc = renderConnector(ScType.TempArc);
  const permArc = renderConnector(ScType.PermArc);
  const tempPosArc = renderConnector(ScType.TempPosArc);
  assert.ok(
    tempArc.strokeDashes.some((d) => d.length === 2 && d[0] === 2 && d[1] === 3),
    'TempArc (?..?>) must draw temporal [2, 3] dash',
  );
  assert.ok(
    tempArc.strokeDashes.some((d) => d.length === 2 && d[0] === 4 && d[1] === 4),
    'TempArc (?..?>) must retain [4, 4] undef overlay',
  );
  assert.equal(
    permArc.strokeDashes.some((d) => d.length === 2 && d[0] === 2 && d[1] === 3),
    false,
    'PermArc must not draw temporal [2, 3] dash',
  );
  assert.equal(
    tempPosArc.strokeDashes.some((d) => d.length === 2 && d[0] === 4 && d[1] === 4),
    false,
    'TempPosArc must not draw [4, 4] undef overlay',
  );

  // RG-M8: Unoriented Connector / ConstConnector / VarConnector must NOT draw arrowheads,
  // while still drawing the `?` badge (distinct from both Arc and CommonEdge).
  for (const [conn, arc, edge] of [
    [ScType.Connector, ScType.Arc, ScType.CommonEdge],
    [ScType.ConstConnector, ScType.ConstArc, ScType.ConstCommonEdge],
    [ScType.VarConnector, ScType.VarArc, ScType.VarCommonEdge],
  ] as const) {
    const connCtx = renderConnector(conn);
    const arcCtx = renderConnector(arc);
    const edgeCtx = renderConnector(edge);
    assert.equal(connCtx.rotations.length, 0, `Connector 0x${conn.value.toString(16)} must not draw an arrowhead`);
    assert.ok(connCtx.texts.includes('?'), `Connector 0x${conn.value.toString(16)} must draw ? badge`);
    assert.equal(arcCtx.rotations.length, 1, `Arc 0x${arc.value.toString(16)} must draw an arrowhead`);
    assert.equal(edgeCtx.rotations.length, 0);
    assert.equal(edgeCtx.texts.includes('?'), false);
  }
});

test('RG-M4: hiddenIds hides contours, buses, pairs, nodes, labels, and selection handles', () => {
  const doc = createDocument();
  const contour = createContour(doc, {
    systemIdtf: 'c_hidden',
    points: [
      { x: 0, y: 0 },
      { x: 300, y: 0 },
      { x: 300, y: 200 },
      { x: 0, y: 200 },
    ],
  });
  const n1 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n1', pos: { x: 60, y: 60 } });
  const n2 = createNode(doc, { scType: ScType.ConstNode.value, systemIdtf: 'n2', pos: { x: 240, y: 60 } });
  const bus = createBus(doc, {
    ownerId: n1.id,
    points: [
      { x: 60, y: 60 },
      { x: 60, y: 150 },
    ],
  });
  const pair = createPair(doc, { scType: ScType.ConstPermPosArc.value, beginId: bus.id, endId: n2.id, beginDot: 0.5 });
  const hiddenIds = new Set([contour.id, n1.id, n2.id, bus.id, pair.id]);
  const surface = { width: 400, height: 300, pixelRatio: 1 };
  const vp = createViewport();

  const hiddenCtx = new MockCanvas2DContext();
  renderScene(hiddenCtx, doc, buildSceneGeometry(doc), vp, surface, {
    overlay: { gridStyle: 'none', hiddenIds, selectedIds: hiddenIds },
  });

  const emptyDoc = createDocument();
  const emptyCtx = new MockCanvas2DContext();
  renderScene(emptyCtx, emptyDoc, buildSceneGeometry(emptyDoc), vp, surface, {
    overlay: { gridStyle: 'none' },
  });

  assert.equal(hiddenCtx.saveDepth, 0);
  assert.deepEqual(hiddenCtx.ops, emptyCtx.ops);
  assert.deepEqual(hiddenCtx.texts, []);
});

test('RG-C4, RG-M1, RG-M7, RG-m1 & direct exports: labelAnchor, resolveElementColor, draw*, fontSize, zero-seg arrow', () => {
  // RG-C4: invalid surface & pixelRatio must not poison CTM or emit negative fillRects.
  const emptyDoc = createDocument();
  const badSurfCtx = new MockCanvas2DContext();
  renderScene(badSurfCtx, emptyDoc, buildSceneGeometry(emptyDoc), createViewport(), {
    width: -100,
    height: 100,
    pixelRatio: Infinity,
  });
  assert.equal(badSurfCtx.saveDepth, 0);

  // RG-M7: invalid fontSize falls back to 13px with positive halo height.
  for (const badSize of [-10, 0, Number.NaN, Infinity]) {
    const ctx = new MockCanvas2DContext();
    drawLabel(ctx, 'Test', { x: 50, y: 50 }, LIGHT_THEME, { fontSize: badSize });
    assert.equal(ctx.saveDepth, 0);
    assert.equal(ctx.fillRects.length, 1);
    assert.equal(ctx.fillRects[0]!.h, 17);
  }
  // Empty label emits nothing.
  const emptyLabelCtx = new MockCanvas2DContext();
  drawLabel(emptyLabelCtx, '', { x: 0, y: 0 }, LIGHT_THEME);
  assert.equal(emptyLabelCtx.ops.length, 0);

  // RG-m1: zero-length final segment aims arrowhead along previous non-zero segment (45 deg, not 0 deg).
  const arrowCtx = new MockCanvas2DContext();
  drawPairPolyline(
    arrowCtx,
    ScType.ConstPermPosArc.value,
    [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 100 },
    ],
    LIGHT_THEME.defaultStroke,
    LIGHT_THEME,
  );
  assert.equal(arrowCtx.saveDepth, 0);
  assert.equal(arrowCtx.rotations.length, 1);
  assert.ok(Math.abs(arrowCtx.rotations[0]! - Math.PI / 4) < 1e-6, `expected 45deg, got ${arrowCtx.rotations[0]}`);

  // Direct exports: resolveElementColor, labelAnchorForElement (incl. NaN first vertex), drawPair/Bus/Contour/Node.
  assert.equal(resolveElementColor(0, LIGHT_THEME), LIGHT_THEME.defaultStroke);
  assert.equal(resolveElementColor(Number.NaN, DARK_THEME), DARK_THEME.defaultStroke);
  assert.equal(resolveElementColor(0x00ff0a, LIGHT_THEME), '#00ff0a');

  const doc = createDocument();
  const n = createNode(doc, {
    scType: ScType.ConstNodeLink.value,
    pos: { x: 100, y: 100 },
    content: { kind: 'data', mimeType: 'image/png', fileName: 'pic.png', visible: true, data: 'AAAA' },
  });
  const b = createBus(doc, {
    ownerId: n.id,
    points: [
      { x: 100, y: 100 },
      { x: 100, y: 200 },
    ],
  });
  const p = createPair(doc, { scType: ScType.ConstCommonArc.value, beginId: n.id, endId: b.id, endDot: 0.5 });
  const c = createContour(doc, {
    points: [
      { x: 10, y: 20 },
      { x: 110, y: 20 },
      { x: 110, y: 120 },
    ],
  });
  c.points = [{ x: Number.NaN, y: Number.NaN }, ...c.points];
  const geom = buildSceneGeometry(doc);

  // RG-M1: labelAnchorForElement ignores NaN in 1st contour vertex.
  assert.deepEqual(labelAnchorForElement(c, geom), { x: 20, y: 10 });
  assert.ok(labelAnchorForElement(n, geom) !== null);
  assert.ok(labelAnchorForElement(b, geom) !== null);
  assert.ok(labelAnchorForElement(p, geom) !== null);

  const directCtx = new MockCanvas2DContext();
  drawNode(directCtx, n, estimateLinkBox(n), LIGHT_THEME, { selected: true });
  drawBus(directCtx, b, geom.busPolylines.get(b.id)!, LIGHT_THEME, { hovered: true });
  drawPair(directCtx, p, geom.pairPolylines.get(p.id)!, LIGHT_THEME, { selected: true });
  drawContour(directCtx, c, LIGHT_THEME, { hovered: true });
  assert.equal(directCtx.saveDepth, 0);
  assert.deepEqual(directCtx.dataImages, ['data:image/png;base64,AAAA']);

  // RG-M1: drawContour on ±1e308 vertices and drawSelectionHandles on 1e308 pair keep all coordinates finite.
  const farDoc = createDocument();
  const farContour = createContour(farDoc, {
    points: [
      { x: -1e308, y: 0 },
      { x: 1e308, y: 0 },
      { x: 0, y: 1e308 },
    ],
  });
  const fa = createNode(farDoc, { scType: ScType.ConstNode.value, pos: { x: 1e308, y: 0 } });
  const fb = createNode(farDoc, { scType: ScType.ConstNode.value, pos: { x: 1e308, y: 100 } });
  const fp = createPair(farDoc, { scType: ScType.ConstCommonArc.value, beginId: fa.id, endId: fb.id });
  const farCtx = new MockCanvas2DContext();
  drawContour(farCtx, farContour, LIGHT_THEME);
  renderScene(
    farCtx,
    farDoc,
    buildSceneGeometry(farDoc),
    createViewport(),
    { width: 400, height: 300, pixelRatio: 1 },
    {
      overlay: { gridStyle: 'none', selectedIds: new Set([fp.id]) },
    },
  );
  assert.equal(farCtx.saveDepth, 0);

  // RG-M2: bowtie contour (effectiveArea=40000) paints BEFORE smaller inner contour (area=1200), matching hitTest.
  const zDoc = createDocument();
  const bowtie = createContour(zDoc, {
    points: [
      { x: 0, y: 0 },
      { x: 200, y: 200 },
      { x: 200, y: 0 },
      { x: 0, y: 200 },
    ],
  });
  bowtie.shapeColor = 0xff0000;
  const inner = createContour(zDoc, {
    points: [
      { x: 10, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 120 },
      { x: 10, y: 120 },
    ],
  });
  inner.shapeColor = 0x00ff00;
  const strokeOrder: string[] = [];
  const zCtx = new MockCanvas2DContext();
  const origStroke = zCtx.stroke.bind(zCtx);
  zCtx.stroke = () => {
    strokeOrder.push(zCtx.strokeStyle);
    origStroke();
  };
  renderScene(
    zCtx,
    zDoc,
    buildSceneGeometry(zDoc),
    createViewport(),
    { width: 300, height: 300, pixelRatio: 1 },
    {
      overlay: { gridStyle: 'none' },
    },
  );
  assert.deepEqual(strokeOrder, ['#ff0000', '#00ff00']);

  // RG-M9: drawLabel guards bad measureText (< 0 / NaN) and non-finite anchor.
  const badMeasureCtx = new MockCanvas2DContext();
  badMeasureCtx.measureText = () => ({ width: -50 });
  drawLabel(badMeasureCtx, 'Safe', { x: 10, y: 10 }, LIGHT_THEME);
  assert.equal(badMeasureCtx.fillRects.length, 1);
  assert.ok(badMeasureCtx.fillRects[0]!.w > 8);
  drawLabel(badMeasureCtx, 'Skip', { x: Number.NaN, y: 10 }, LIGHT_THEME);
  assert.equal(badMeasureCtx.fillRects.length, 1);
});

test('RG-C1 & RG-C2: grid and neg/fuz tick loops stay strictly bounded on extreme pan, zoom, surface, and edge length', () => {
  const emptyDoc = createDocument();
  const emptyGeom = buildSceneGeometry(emptyDoc);

  // RG-C1: all 4 historical infinite-loop / OOM DoS vectors complete in bounded operations.
  const hostileViewports = [
    { panX: -1e18, panY: 0, zoom: 1 },
    { panX: 0, panY: 0, zoom: -1 },
    { panX: 0, panY: 0, zoom: 1e-308 },
    { panX: 0, panY: 0, zoom: 0 },
    { panX: Number.NaN, panY: 0, zoom: 1 },
  ];
  for (const gridStyle of ['lines', 'dots'] as const) {
    for (const vp of hostileViewports) {
      const ctx = new MockCanvas2DContext();
      renderScene(ctx, emptyDoc, emptyGeom, vp, { width: 800, height: 600, pixelRatio: 1 }, { overlay: { gridStyle } });
      assert.equal(ctx.saveDepth, 0);
      assert.ok(ctx.ops.length < 30_000, `grid ${gridStyle} exploded on vp=${JSON.stringify(vp)}: ${ctx.ops.length}`);
    }

    // 1e6 x 1e6 surface (previously 1.6e9 fillRects for dots).
    const hugeCtx = new MockCanvas2DContext();
    renderScene(
      hugeCtx,
      emptyDoc,
      emptyGeom,
      createViewport(),
      { width: 1e6, height: 1e6, pixelRatio: 1 },
      { overlay: { gridStyle } },
    );
    assert.equal(hugeCtx.saveDepth, 0);
    assert.ok(hugeCtx.fillRects.length <= 25_001, `dot grid exceeded 25k cap: ${hugeCtx.fillRects.length}`);
    assert.ok(hugeCtx.ops.length <= 35_000, `huge surface grid ${gridStyle} exceeded cap: ${hugeCtx.ops.length}`);
  }

  // RG-C2: 1e9 and 1e308 neg/fuz arcs cap tick count at <= 2000.
  for (const scType of [ScType.ConstPermNegArc.value, ScType.ConstFuzArc.value]) {
    const ctx9 = new MockCanvas2DContext();
    drawPairPolyline(
      ctx9,
      scType,
      [
        { x: 0, y: 0 },
        { x: 1e9, y: 0 },
      ],
      LIGHT_THEME.defaultStroke,
      LIGHT_THEME,
    );
    assert.equal(ctx9.saveDepth, 0);
    // <= 2000 ticks + 1 arrowhead rotation.
    assert.ok(
      ctx9.rotations.length > 10 && ctx9.rotations.length <= 2001,
      `unexpected tick count: ${ctx9.rotations.length}`,
    );

    const ctx308 = new MockCanvas2DContext();
    drawPairPolyline(
      ctx308,
      scType,
      [
        { x: -1e308, y: 0 },
        { x: 1e308, y: 0 },
      ],
      LIGHT_THEME.defaultStroke,
      LIGHT_THEME,
    );
    assert.equal(ctx308.saveDepth, 0);
    assert.ok(ctx308.rotations.length <= 2001);
  }
});
