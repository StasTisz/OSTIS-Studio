/*
 * Tight scene bounding-box calculation and high-level SVG scene export facade built on top
 * of `SvgCanvas2DContext` and `renderScene`. Pure ES2023 without DOM dependencies.
 */

import { buildDisplayLabelResolver, type ScgDocument } from '../core/model.ts';
import { decomposeConnectorScType, isNotDefineNodeScType, isVarNodeScType } from '../core/types.ts';
import type { RenderTheme } from './alphabet.ts';
import { resolvePairBadge } from './connectorGlyphs.ts';
import {
  BUS_WIDTH,
  NODE_NOT_DEFINE_RADIUS,
  NODE_RADIUS,
  NODE_VAR_HALF,
  type Rect,
  type SceneGeometry,
} from './geometry.ts';
import { DARK_THEME, LIGHT_THEME, labelAnchorForElement, renderScene, type GridStyle } from './renderer.ts';
import { SvgCanvas2DContext } from './svgContext.ts';
import type { Viewport } from './viewport.ts';

/** Options controlling tight export bounding-box computation in `computeExportBounds`. */
export interface ExportBoundsOptions {
  readonly hiddenIds?: ReadonlySet<string>;
  readonly padding?: number;
  readonly measureLabelWidth?: (text: string, font: string) => number;
}

const DEFAULT_PADDING = 36;
const EMPTY_BOUNDS: Rect = { minX: 0, minY: 0, maxX: 640, maxY: 400 };

function pairHalfExtent(scType: number): number {
  const d = decomposeConnectorScType(scType);
  if (resolvePairBadge(scType, d) !== null) return 7.1;
  if (d.positivity === 'neg' || d.positivity === 'fuz') return 5.8;
  return 3.5;
}

/** Computes tight scene bounds covering all visible elements and their rendered labels plus `padding`. */
export function computeExportBounds(
  doc: ScgDocument,
  geometry: SceneGeometry,
  options: ExportBoundsOptions = {},
): Rect {
  const rawPad = options.padding;
  const pad = rawPad !== undefined && Number.isFinite(rawPad) && rawPad >= 0 ? rawPad : DEFAULT_PADDING;
  const hiddenIds = options.hiddenIds;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expand = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  const expandWithMargin = (x: number, y: number, margin: number): void => {
    expand(x - margin, y - margin);
    expand(x + margin, y + margin);
  };

  for (const el of doc.elements.values()) {
    if (hiddenIds?.has(el.id)) continue;
    if (el.kind === 'node') {
      const box = geometry.linkBoxes.get(el.id);
      if (box !== undefined) {
        expand(el.pos.x - box.width / 2 - 1, el.pos.y - box.height / 2 - 1);
        expand(el.pos.x + box.width / 2 + 1, el.pos.y + box.height / 2 + 1);
      } else {
        const isNotDef = isNotDefineNodeScType(el.scType);
        const r =
          (isNotDef ? NODE_NOT_DEFINE_RADIUS : isVarNodeScType(el.scType) ? NODE_VAR_HALF : NODE_RADIUS) +
          (isNotDef ? 0 : 1);
        expand(el.pos.x - r, el.pos.y - r);
        expand(el.pos.x + r, el.pos.y + r);
      }
    } else if (el.kind === 'bus') {
      for (const p of geometry.busPolylines.get(el.id) ?? el.points) expandWithMargin(p.x, p.y, BUS_WIDTH / 2);
    } else if (el.kind === 'contour') {
      for (const p of el.points) expandWithMargin(p.x, p.y, 1);
    } else {
      const margin = pairHalfExtent(el.scType);
      for (const p of geometry.pairPolylines.get(el.id) ?? []) expandWithMargin(p.x, p.y, margin);
    }
  }

  if (doc.elements.size > 0) {
    const resolveLabel = buildDisplayLabelResolver(doc, 'lang_ru', { hideSyntheticSets: true });
    for (const el of doc.elements.values()) {
      if (hiddenIds?.has(el.id)) continue;
      const label = resolveLabel(el);
      if (label.length === 0) continue;
      const anchor = labelAnchorForElement(el, geometry);
      if (anchor === null) continue;
      const rawSize = el.text.fontSize;
      const fontSize = rawSize !== undefined && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 13;
      const fontFamily =
        el.text.font && el.text.font.length > 0 ? el.text.font : 'system-ui, -apple-system, sans-serif';
      const font = `italic 600 ${fontSize}px ${fontFamily}`;
      const rawWidth =
        options.measureLabelWidth !== undefined
          ? options.measureLabelWidth(label, font)
          : label.length * fontSize * 0.62;
      const width = Number.isFinite(rawWidth) && rawWidth >= 0 ? rawWidth : label.length * fontSize * 0.62;
      expand(anchor.x - 4, anchor.y - fontSize / 2 - 2);
      expand(anchor.x + width + 6, anchor.y + fontSize / 2 + 2);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return { ...EMPTY_BOUNDS };
  }
  const outMinX = Math.floor(minX - pad);
  const outMinY = Math.floor(minY - pad);
  const outMaxX = Math.ceil(maxX + pad);
  const outMaxY = Math.ceil(maxY + pad);
  if (
    !Number.isFinite(outMinX) ||
    !Number.isFinite(outMinY) ||
    !Number.isFinite(outMaxX) ||
    !Number.isFinite(outMaxY) ||
    !Number.isFinite(outMaxX - outMinX) ||
    !Number.isFinite(outMaxY - outMinY)
  ) {
    return { ...EMPTY_BOUNDS };
  }
  return { minX: outMinX, minY: outMinY, maxX: outMaxX, maxY: outMaxY };
}

/** Options for pure-ES2023 vector SVG export via `renderSceneToSvg`. */
export interface SvgExportOptions {
  readonly theme?: RenderTheme;
  readonly gridStyle?: GridStyle;
  readonly hiddenIds?: ReadonlySet<string>;
  readonly padding?: number;
  readonly measureText?: (text: string, font: string) => number;
}

/** Renders a document to a standalone SVG string using `renderScene` + `SvgCanvas2DContext` with 1:1 visual parity. */
export function renderSceneToSvg(
  doc: ScgDocument,
  geometry: SceneGeometry,
  options: SvgExportOptions = {},
): { readonly svg: string; readonly width: number; readonly height: number } {
  const bounds = computeExportBounds(doc, geometry, {
    ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
    ...(options.padding !== undefined ? { padding: options.padding } : {}),
    ...(options.measureText !== undefined ? { measureLabelWidth: options.measureText } : {}),
  });
  const rawW = bounds.maxX - bounds.minX;
  const rawH = bounds.maxY - bounds.minY;
  const width = Number.isFinite(rawW) && rawW >= 1 ? rawW : EMPTY_BOUNDS.maxX;
  const height = Number.isFinite(rawH) && rawH >= 1 ? rawH : EMPTY_BOUNDS.maxY;
  const viewport: Viewport = { zoom: 1, panX: -bounds.minX, panY: -bounds.minY };
  const svgCtx = new SvgCanvas2DContext(options.measureText);
  const theme = options.theme ?? LIGHT_THEME;
  renderScene(
    svgCtx,
    doc,
    geometry,
    viewport,
    { width, height, pixelRatio: 1 },
    {
      theme,
      overlay: {
        gridStyle: options.gridStyle ?? 'none',
        ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
      },
    },
  );
  return { svg: svgCtx.toSvgString(width, height), width, height };
}

export { DARK_THEME, LIGHT_THEME };
