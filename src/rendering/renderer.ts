/*
 * HiDPI Canvas 2D scene renderer for SCg documents, overlays, selection handles, and live
 * pen/mouse previews.
 */

import {
  buildDisplayLabelResolver,
  type Point,
  type ScgContour,
  type ScgDocument,
  type ScgElement,
  type ScgPair,
} from '../core/model.ts';
import { isVarNodeScType } from '../core/types.ts';
import {
  DARK_THEME,
  LIGHT_THEME,
  drawBus,
  drawContour,
  drawLabel,
  drawNode,
  drawPair,
  drawPairPolyline,
  type ElementDrawState,
  type RenderTheme,
} from './alphabet.ts';
import type { Canvas2DContext } from './canvas.ts';
import {
  NODE_RADIUS,
  NODE_VAR_HALF,
  contourDepth,
  effectiveContourArea,
  isVisibleLink,
  pointOnPolyline,
  type SceneGeometry,
} from './geometry.ts';
import type { HitResult } from './hitTest.ts';
import type { Viewport } from './viewport.ts';

/** Transient connector polyline preview rendered while drawing a pair. */
export interface PairPreview {
  readonly scType: number;
  readonly points: readonly Point[];
}

/** Transient freehand stroke preview rendered while drawing a bus or contour. */
export interface StrokePreview {
  readonly points: readonly Point[];
  readonly closed?: boolean;
}

/** Background canvas grid mode (`lines` CAD grid, `dots` dot matrix, or `none`). */
export type GridStyle = 'lines' | 'dots' | 'none';

/** Ephemeral interaction and visibility overlays passed to `renderScene`. */
export interface RenderOverlayState {
  readonly selectedIds?: ReadonlySet<string>;
  readonly hoveredId?: string | null;
  readonly snapTarget?: HitResult | null;
  readonly pairPreview?: PairPreview | null;
  readonly strokePreview?: StrokePreview | null;
  readonly showGrid?: boolean;
  readonly gridStyle?: GridStyle;
  readonly hiddenIds?: ReadonlySet<string>;
}

/** Target surface dimensions in CSS pixels plus device pixel ratio. */
export interface RenderSurface {
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
}

/** Theme and overlay configuration accepted by `renderScene`. */
export interface RenderOptions {
  readonly theme?: RenderTheme;
  readonly overlay?: RenderOverlayState;
}

const MAX_GRID_LINES = 2000;
const MAX_GRID_DOTS = 25000;
const MAX_SAFE_GRID_INDEX = Math.floor(Number.MAX_SAFE_INTEGER / 2);

function isValidViewport(vp: Viewport): boolean {
  return Number.isFinite(vp.zoom) && vp.zoom > 0 && Number.isFinite(vp.panX) && Number.isFinite(vp.panY);
}

function computeGridSteps(zoom: number): { stepScene: number; stepScreen: number } | null {
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  const log2Base = Math.log2(25) + Math.log2(zoom);
  let k = 0;
  if (log2Base < 4) {
    k = Math.ceil(4 - log2Base);
  } else if (log2Base > 6) {
    k = -Math.ceil(log2Base - 6);
  }
  const stepScene = 25 * 2 ** k;
  const stepScreen = stepScene * zoom;
  if (!Number.isFinite(stepScene) || stepScene <= 0 || !Number.isFinite(stepScreen) || stepScreen <= 0) {
    return null;
  }
  return { stepScene, stepScreen };
}

function drawGrid(ctx: Canvas2DContext, viewport: Viewport, surface: RenderSurface, theme: RenderTheme): void {
  if (!isValidViewport(viewport) || surface.width <= 0 || surface.height <= 0) return;
  const steps = computeGridSteps(viewport.zoom);
  if (steps === null) return;
  let { stepScene, stepScreen } = steps;

  const maxDim = Math.max(surface.width, surface.height);
  if (maxDim / stepScreen > MAX_GRID_LINES) {
    const scalePow = Math.ceil(Math.log2(maxDim / (stepScreen * MAX_GRID_LINES)));
    const mult = 2 ** scalePow;
    stepScene *= mult;
    stepScreen *= mult;
  }
  if (!Number.isFinite(stepScene) || !Number.isFinite(stepScreen) || stepScreen <= 0) return;

  const minSceneX = -viewport.panX / viewport.zoom;
  const maxSceneX = (surface.width - viewport.panX) / viewport.zoom;
  const minSceneY = -viewport.panY / viewport.zoom;
  const maxSceneY = (surface.height - viewport.panY) / viewport.zoom;

  const startKx = Math.ceil(minSceneX / stepScene);
  const endKx = Math.floor(maxSceneX / stepScene);
  const startKy = Math.ceil(minSceneY / stepScene);
  const endKy = Math.floor(maxSceneY / stepScene);

  const safeX =
    Number.isFinite(startKx) &&
    Number.isFinite(endKx) &&
    Math.abs(startKx) <= MAX_SAFE_GRID_INDEX &&
    Math.abs(endKx) <= MAX_SAFE_GRID_INDEX;
  const safeY =
    Number.isFinite(startKy) &&
    Number.isFinite(endKy) &&
    Math.abs(startKy) <= MAX_SAFE_GRID_INDEX &&
    Math.abs(endKy) <= MAX_SAFE_GRID_INDEX;
  const countX = safeX ? Math.min(MAX_GRID_LINES, Math.max(0, endKx - startKx + 1)) : 0;
  const countY = safeY ? Math.min(MAX_GRID_LINES, Math.max(0, endKy - startKy + 1)) : 0;

  ctx.save();
  ctx.lineWidth = 1;

  // Minor grid lines
  ctx.strokeStyle = theme.gridDot;
  ctx.beginPath();
  for (let i = 0; i < countX; i++) {
    const kx = startKx + i;
    if (((kx % 5) + 5) % 5 === 0) continue;
    const x = Math.round(viewport.panX + kx * stepScreen) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, surface.height);
  }
  for (let i = 0; i < countY; i++) {
    const ky = startKy + i;
    if (((ky % 5) + 5) % 5 === 0) continue;
    const y = Math.round(viewport.panY + ky * stepScreen) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(surface.width, y);
  }
  ctx.stroke();

  // Major 5x grid lines
  ctx.strokeStyle = theme.gridMajor;
  ctx.beginPath();
  for (let i = 0; i < countX; i++) {
    const kx = startKx + i;
    if (((kx % 5) + 5) % 5 !== 0) continue;
    const x = Math.round(viewport.panX + kx * stepScreen) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, surface.height);
  }
  for (let i = 0; i < countY; i++) {
    const ky = startKy + i;
    if (((ky % 5) + 5) % 5 !== 0) continue;
    const y = Math.round(viewport.panY + ky * stepScreen) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(surface.width, y);
  }
  ctx.stroke();

  // CAD X/Y origin axes + UCS origin marker at (0, 0)
  const originX = Math.round(viewport.panX) + 0.5;
  const originY = Math.round(viewport.panY) + 0.5;
  if (originY >= 0 && originY <= surface.height) {
    ctx.strokeStyle = theme.axisX;
    ctx.beginPath();
    ctx.moveTo(0, originY);
    ctx.lineTo(surface.width, originY);
    ctx.stroke();
  }
  if (originX >= 0 && originX <= surface.width) {
    ctx.strokeStyle = theme.axisY;
    ctx.beginPath();
    ctx.moveTo(originX, 0);
    ctx.lineTo(originX, surface.height);
    ctx.stroke();
  }
  if (originX >= -8 && originX <= surface.width + 8 && originY >= -8 && originY <= surface.height + 8) {
    ctx.strokeStyle = theme.gridMajor;
    ctx.strokeRect(originX - 3, originY - 3, 6, 6);
  }

  ctx.restore();
}

function drawDotGrid(ctx: Canvas2DContext, viewport: Viewport, surface: RenderSurface, theme: RenderTheme): void {
  if (!isValidViewport(viewport) || surface.width <= 0 || surface.height <= 0) return;
  const steps = computeGridSteps(viewport.zoom);
  if (steps === null) return;
  let stepScreen = steps.stepScreen;

  const estCols = surface.width / stepScreen + 1;
  const estRows = surface.height / stepScreen + 1;
  if (estCols * estRows > MAX_GRID_DOTS) {
    const scale = Math.ceil(Math.sqrt((estCols * estRows) / MAX_GRID_DOTS));
    stepScreen *= scale;
  }
  if (!Number.isFinite(stepScreen) || stepScreen <= 0) return;

  const offsetX = ((viewport.panX % stepScreen) + stepScreen) % stepScreen;
  const offsetY = ((viewport.panY % stepScreen) + stepScreen) % stepScreen;
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return;

  const cols = Math.min(MAX_GRID_DOTS, Math.floor((surface.width - offsetX) / stepScreen) + 1);
  const rows = Math.min(MAX_GRID_DOTS, Math.floor((surface.height - offsetY) / stepScreen) + 1);

  ctx.save();
  ctx.fillStyle = theme.gridMajor;
  let drawn = 0;
  for (let ix = 0; ix < cols && drawn < MAX_GRID_DOTS; ix++) {
    const x = offsetX + ix * stepScreen;
    for (let iy = 0; iy < rows && drawn < MAX_GRID_DOTS; iy++) {
      const y = offsetY + iy * stepScreen;
      ctx.fillRect(Math.round(x) - 1, Math.round(y) - 1, 2, 2);
      drawn++;
    }
  }
  ctx.restore();
}

/** Computes the default scene-coordinate anchor for an element's italic display label. */
export function labelAnchorForElement(el: ScgElement, geometry: SceneGeometry): Point | null {
  switch (el.kind) {
    case 'node': {
      const box = geometry.linkBoxes.get(el.id);
      if (box !== undefined && isVisibleLink(el)) {
        return { x: el.pos.x - box.width / 2, y: el.pos.y + box.height / 2 + 12 };
      }
      const offset = isVarNodeScType(el.scType) ? NODE_VAR_HALF : NODE_RADIUS;
      return { x: el.pos.x + offset + 6, y: el.pos.y - offset - 2 };
    }
    case 'pair': {
      const pts = geometry.pairPolylines.get(el.id);
      if (pts === undefined || pts.length < 2) return null;
      const mid = pointOnPolyline(pts, (pts.length - 1) / 2);
      return { x: mid.x + 8, y: mid.y - 8 };
    }
    case 'bus': {
      const pts = geometry.busPolylines.get(el.id) ?? el.points;
      if (pts.length < 2) return null;
      const mid = pointOnPolyline(pts, 0.5);
      return { x: mid.x + 8, y: mid.y };
    }
    case 'contour': {
      let minX = Infinity;
      let minY = Infinity;
      for (const p of el.points) {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
      }
      if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
      return { x: minX + 10, y: minY - 10 };
    }
  }
}

function drawSelectionHandles(ctx: Canvas2DContext, el: ScgElement, geometry: SceneGeometry, theme: RenderTheme): void {
  if (el.kind === 'node') return;

  ctx.save();
  ctx.setLineDash([]);

  if (el.kind === 'pair') {
    const poly = geometry.pairPolylines.get(el.id);
    // Draw subtle circular midpoint handles so even straight pairs can be bent by dragging.
    if (poly !== undefined && poly.length >= 2) {
      ctx.fillStyle = theme.nodeFill;
      ctx.strokeStyle = theme.selectionColor;
      ctx.lineWidth = 1.4;
      ctx.globalAlpha = 0.72;
      for (let i = 0; i < poly.length - 1; i++) {
        const a = poly[i];
        const b = poly[i + 1];
        if (a === undefined || b === undefined) continue;
        const midX = a.x * 0.5 + b.x * 0.5;
        const midY = a.y * 0.5 + b.y * 0.5;
        if (!Number.isFinite(midX) || !Number.isFinite(midY)) continue;
        ctx.beginPath();
        ctx.arc(midX, midY, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Draw crisp square handles on actual bend points (`pair.points`).
    ctx.fillStyle = theme.nodeFill;
    ctx.strokeStyle = theme.selectionColor;
    ctx.lineWidth = 2;
    for (const p of el.points) {
      ctx.beginPath();
      ctx.rect(p.x - 4.5, p.y - 4.5, 9, 9);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  const pts = el.kind === 'contour' ? el.points : (geometry.busPolylines.get(el.id) ?? el.points).slice(1);
  ctx.fillStyle = theme.nodeFill;
  ctx.strokeStyle = theme.selectionColor;
  ctx.lineWidth = 1.75;
  for (const p of pts) {
    ctx.beginPath();
    ctx.rect(p.x - 4.5, p.y - 4.5, 9, 9);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Renders the full SCg scene onto `ctx` using HiDPI pixel scaling and camera transforms.
 */
export function renderScene(
  ctx: Canvas2DContext,
  doc: ScgDocument,
  geometry: SceneGeometry,
  viewport: Viewport,
  surface: RenderSurface,
  options: RenderOptions = {},
): void {
  const theme = options.theme ?? LIGHT_THEME;
  const overlay = options.overlay ?? {};
  const dpr = Number.isFinite(surface.pixelRatio) && surface.pixelRatio > 0 ? surface.pixelRatio : 1;
  const surfW = Number.isFinite(surface.width) && surface.width > 0 ? surface.width : 0;
  const surfH = Number.isFinite(surface.height) && surface.height > 0 ? surface.height : 0;
  const safeSurface: RenderSurface = { width: surfW, height: surfH, pixelRatio: dpr };

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, surfW, surfH);
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, surfW, surfH);

  if (!isValidViewport(viewport)) {
    ctx.restore();
    return;
  }

  const gridStyle: GridStyle = overlay.gridStyle ?? (overlay.showGrid === false ? 'none' : 'lines');
  if (gridStyle === 'lines') {
    drawGrid(ctx, viewport, safeSurface, theme);
  } else if (gridStyle === 'dots') {
    drawDotGrid(ctx, viewport, safeSurface, theme);
  }

  ctx.translate(viewport.panX, viewport.panY);
  ctx.scale(viewport.zoom, viewport.zoom);

  const selectedIds = overlay.selectedIds;
  const hoveredId = overlay.hoveredId ?? null;
  const hiddenIds = overlay.hiddenIds;
  const stateOf = (id: string): ElementDrawState => ({
    selected: selectedIds?.has(id) ?? false,
    hovered: hoveredId === id,
  });

  // 1. Contours (outer contours first, then nested inner contours; matches hitTest effectiveContourArea).
  const contours: { contour: ScgContour; depth: number; area: number }[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour' && !hiddenIds?.has(el.id)) {
      contours.push({ contour: el, depth: contourDepth(doc, el), area: effectiveContourArea(el.points) });
    }
  }
  contours.sort((a, b) => a.depth - b.depth || (b.area === a.area ? 0 : b.area > a.area ? 1 : -1));
  for (const entry of contours) {
    drawContour(ctx, entry.contour, theme, stateOf(entry.contour.id));
  }

  // 2. Buses.
  for (const el of doc.elements.values()) {
    if (el.kind === 'bus' && !hiddenIds?.has(el.id)) {
      const poly = geometry.busPolylines.get(el.id) ?? el.points;
      drawBus(ctx, el, poly, theme, stateOf(el.id));
    }
  }

  // 3. Pairs (drawn in geometry resolution order so base pairs precede pairs-on-pairs).
  for (const [pairId, poly] of geometry.pairPolylines) {
    if (hiddenIds?.has(pairId)) continue;
    const el = doc.elements.get(pairId);
    if (el?.kind === 'pair') {
      drawPair(ctx, el as ScgPair, poly, theme, stateOf(pairId));
    }
  }

  // 4. Nodes and visible sc-links.
  for (const el of doc.elements.values()) {
    if (el.kind === 'node' && !hiddenIds?.has(el.id)) {
      drawNode(ctx, el, geometry.linkBoxes.get(el.id), theme, stateOf(el.id));
    }
  }

  // 5. Identifier labels on top of shapes so they stay readable.
  const resolveLabel = buildDisplayLabelResolver(doc, 'lang_ru', { hideSyntheticSets: true });
  for (const el of doc.elements.values()) {
    if (hiddenIds?.has(el.id)) continue;
    const label = resolveLabel(el);
    if (label.length === 0) continue;
    const anchor = labelAnchorForElement(el, geometry);
    if (anchor !== null) drawLabel(ctx, label, anchor, theme, el.text);
  }

  // 6. Selected element handles and live drawing/snapping previews.
  if (selectedIds !== undefined) {
    for (const id of selectedIds) {
      if (hiddenIds?.has(id)) continue;
      const el = doc.elements.get(id);
      if (el !== undefined) drawSelectionHandles(ctx, el, geometry, theme);
    }
  }

  if (overlay.pairPreview !== null && overlay.pairPreview !== undefined) {
    drawPairPolyline(ctx, overlay.pairPreview.scType, overlay.pairPreview.points, theme.previewStroke, theme);
  }

  if (
    overlay.strokePreview !== null &&
    overlay.strokePreview !== undefined &&
    overlay.strokePreview.points.length >= 2
  ) {
    const pts = overlay.strokePreview.points;
    ctx.save();
    ctx.strokeStyle = theme.previewStroke;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(pts[0]!.x, pts[0]!.y);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i]!.x, pts[i]!.y);
    }
    if (overlay.strokePreview.closed) ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  if (overlay.snapTarget !== null && overlay.snapTarget !== undefined) {
    const snap = overlay.snapTarget;
    ctx.save();
    ctx.strokeStyle = theme.snapColor;
    ctx.lineWidth = 2.5;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(snap.point.x, snap.point.y, 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}

export { LIGHT_THEME, DARK_THEME };
