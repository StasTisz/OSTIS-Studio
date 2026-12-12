/*
 * Tight scene bounding-box calculation and high-level SVG scene export facade built on top
 * of `SvgCanvas2DContext` and `renderScene`. Pure ES2023 without DOM dependencies.
 */

import { buildDisplayLabelResolver, type ScgDocument } from '../core/model.ts';
import { isNotDefineNodeScType } from '../core/types.ts';
import type { RenderTheme } from './alphabet.ts';
import { NODE_NOT_DEFINE_RADIUS, NODE_RADIUS, type Rect, type SceneGeometry } from './geometry.ts';
import { DARK_THEME, LIGHT_THEME, labelAnchorForElement, renderScene, type GridStyle } from './renderer.ts';
import { SvgCanvas2DContext } from './svgContext.ts';
import type { Viewport } from './viewport.ts';

/** Options controlling tight export bounding-box computation in `computeExportBounds`. */
export interface ExportBoundsOptions {
  readonly hiddenIds?: ReadonlySet<string>;
  readonly padding?: number;
  readonly measureLabelWidth?: (text: string, font: string) => number;
}

/** Computes tight scene bounds covering all visible elements and their rendered labels plus `padding`. */
export function computeExportBounds(
  doc: ScgDocument,
  geometry: SceneGeometry,
  options: ExportBoundsOptions = {},
): Rect {
  const pad = options.padding ?? 36;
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

  for (const el of doc.elements.values()) {
    if (hiddenIds?.has(el.id)) continue;
    if (el.kind === 'node') {
      const box = geometry.linkBoxes.get(el.id);
      if (box !== undefined) {
        expand(el.pos.x - box.width / 2, el.pos.y - box.height / 2);
        expand(el.pos.x + box.width / 2, el.pos.y + box.height / 2);
      } else {
        const r = isNotDefineNodeScType(el.scType) ? NODE_NOT_DEFINE_RADIUS : NODE_RADIUS;
        expand(el.pos.x - r, el.pos.y - r);
        expand(el.pos.x + r, el.pos.y + r);
      }
    } else if (el.kind === 'bus') {
      for (const p of geometry.busPolylines.get(el.id) ?? el.points) expand(p.x, p.y);
    } else if (el.kind === 'contour') {
      for (const p of el.points) expand(p.x, p.y);
    } else {
      for (const p of geometry.pairPolylines.get(el.id) ?? []) expand(p.x, p.y);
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
      const fontSize = el.text.fontSize ?? 13;
      const fontFamily =
        el.text.font && el.text.font.length > 0 ? el.text.font : 'system-ui, -apple-system, sans-serif';
      const font = `italic 600 ${fontSize}px ${fontFamily}`;
      const width =
        options.measureLabelWidth !== undefined
          ? options.measureLabelWidth(label, font)
          : label.length * fontSize * 0.62;
      expand(anchor.x - 4, anchor.y - fontSize / 2 - 2);
      expand(anchor.x + width + 6, anchor.y + fontSize / 2 + 2);
    }
  }

  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 640, maxY: 400 };
  }
  return {
    minX: Math.floor(minX - pad),
    minY: Math.floor(minY - pad),
    maxX: Math.ceil(maxX + pad),
    maxY: Math.ceil(maxY + pad),
  };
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
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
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
