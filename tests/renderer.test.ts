import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus, createContour, createDocument, createNode, createPair } from '../src/core/document.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType } from '../src/core/types.ts';
import { readGwf } from '../src/serialization/gwf/read.ts';
import type { Canvas2DContext, CanvasTextMetricsLike } from '../src/rendering/canvas.ts';
import { buildSceneGeometry } from '../src/rendering/geometry.ts';
import { DARK_THEME, LIGHT_THEME, renderScene } from '../src/rendering/renderer.ts';
import { createViewport, fitBounds } from '../src/rendering/viewport.ts';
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
  private readonly alphaStack: number[] = [];

  private checkFinite(label: string, ...nums: number[]): void {
    for (const n of nums) {
      assert.ok(Number.isFinite(n), `${label} received non-finite number: ${n}`);
    }
  }

  save(): void {
    this.alphaStack.push(this.globalAlpha);
    this.ops.push('save');
  }
  restore(): void {
    const prev = this.alphaStack.pop();
    if (prev !== undefined) this.globalAlpha = prev;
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
    this.strokeAlphas.push(this.globalAlpha);
    this.ops.push('stroke');
  }
  fill(): void {
    this.ops.push('fill');
  }
  setLineDash(segments: number[]): void {
    this.checkFinite('setLineDash', ...segments);
    this.ops.push('setLineDash');
  }
  clearRect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('clearRect', x, y, w, h);
    this.ops.push('clearRect');
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('fillRect', x, y, w, h);
    this.ops.push('fillRect');
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.checkFinite('strokeRect', x, y, w, h);
    this.ops.push('strokeRect');
  }
  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.checkFinite('fillText', x, y);
    if (maxWidth !== undefined) this.checkFinite('fillText.maxWidth', maxWidth);
    assert.equal(typeof text, 'string');
    this.ops.push(`fillText:${text}`);
  }
  measureText(text: string): CanvasTextMetricsLike {
    return { width: text.length * 7 };
  }
}

test('renderScene renders all 17 node types, all 19 pair types, links, bus, contours, and overlays in light & dark themes', () => {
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
          },
        },
      },
    );
    assert.ok(ctx.ops.includes('fillText:Outer contour'));
    assert.ok(ctx.ops.includes('fillText:Hello SCg link'));
    assert.ok(ctx.ops.includes('quadraticCurveTo'));
    assert.ok(ctx.ops.length > 200);
  }
});

test('renderScene renders every real GWF sample without non-finite coordinates', () => {
  for (const name of sampleNames()) {
    const { document } = readGwf(loadSample(name));
    const geom = buildSceneGeometry(document);
    const vp = fitBounds(geom.bounds, 1280, 800);
    const ctx = new MockCanvas2DContext();
    renderScene(ctx, document, geom, vp, { width: 1280, height: 800, pixelRatio: 2 });
    assert.ok(ctx.ops.length > 20, `${name} should emit draw operations`);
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
    assert.ok(ctx.ops.includes('fillText:https://ostis.net'));
    assert.ok(ctx.ops.includes('fillText:Link class'));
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
    return ctx.strokeAlphas;
  };

  const explicitAlphas = renderAlphas(undefined);
  const inferredAlphas = renderAlphas(ScType.ConstNodeNonRole.value);
  assert.ok(explicitAlphas.every((alpha) => alpha === 1));
  assert.ok(inferredAlphas.some((alpha) => alpha < 0.5));
});
