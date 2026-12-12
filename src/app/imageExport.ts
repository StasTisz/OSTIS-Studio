/*
 * Browser Canvas 2D image decoding cache + exact high-resolution PNG (`@4x` HiDPI capped safely)
 * and 1:1 vector SVG export built directly on top of `renderScene` and `renderSceneToSvg`.
 */

import type { ScgDocument } from '../core/model.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import type { Canvas2DContext } from '../rendering/canvas.ts';
import {
  buildContentDataUrl,
  isRenderableImageNode,
  isVisibleLink,
  type SceneGeometry,
} from '../rendering/geometry.ts';
import { renderScene, type GridStyle } from '../rendering/renderer.ts';
import { computeExportBounds, renderSceneToSvg } from '../rendering/exportSvg.ts';
import type { Viewport } from '../rendering/viewport.ts';

interface CachedImageEntry {
  readonly img: HTMLImageElement;
  status: 'loading' | 'ready' | 'error';
}

/** Asynchronous `HTMLImageElement` cache for rendering embedded `image/*` `sc-link` cards on Canvas 2D. */
export interface CanvasImageCache {
  draw(rawCtx: CanvasRenderingContext2D, dataUrl: string, x: number, y: number, w: number, h: number): boolean;
  preload(dataUrls: Iterable<string>): Promise<void>;
}

function drawContainedImage(
  rawCtx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const natW = img.naturalWidth || w;
  const natH = img.naturalHeight || h;
  const scale = Math.min(w / natW, h / natH);
  const drawW = natW * scale;
  const drawH = natH * scale;
  const drawX = x + (w - drawW) / 2;
  const drawY = y + (h - drawH) / 2;
  rawCtx.drawImage(img, drawX, drawY, drawW, drawH);
}

/** Creates a browser `CanvasImageCache`, invoking `onLoad` whenever a newly decoded image finishes loading. */
export function createCanvasImageCache(onLoad?: () => void): CanvasImageCache {
  const cache = new Map<string, CachedImageEntry>();

  const loadEntry = (dataUrl: string): CachedImageEntry => {
    const existing = cache.get(dataUrl);
    if (existing !== undefined) return existing;
    const img = new Image();
    const entry: CachedImageEntry = { img, status: 'loading' };
    cache.set(dataUrl, entry);
    img.onload = () => {
      entry.status = 'ready';
      onLoad?.();
    };
    img.onerror = () => {
      entry.status = 'error';
    };
    img.src = dataUrl;
    if (img.complete && img.naturalWidth > 0) {
      entry.status = 'ready';
    }
    return entry;
  };

  return {
    draw(rawCtx, dataUrl, x, y, w, h) {
      const entry = loadEntry(dataUrl);
      if (entry.status !== 'ready') return false;
      drawContainedImage(rawCtx, entry.img, x, y, w, h);
      return true;
    },
    async preload(dataUrls) {
      const pending: Promise<void>[] = [];
      for (const url of dataUrls) {
        const entry = loadEntry(url);
        if (entry.status !== 'loading') continue;
        pending.push(
          new Promise<void>((resolve) => {
            const done = () => resolve();
            entry.img.addEventListener('load', done, { once: true });
            entry.img.addEventListener('error', done, { once: true });
          }),
        );
      }
      if (pending.length > 0) await Promise.all(pending);
    },
  };
}

/** Attaches `drawDataImage` backed by `cache` onto a browser `CanvasRenderingContext2D` to satisfy `Canvas2DContext`. */
export function wrapCanvas2DContext(rawCtx: CanvasRenderingContext2D, cache: CanvasImageCache): Canvas2DContext {
  const ctx = rawCtx as unknown as Canvas2DContext;
  ctx.drawDataImage = (dataUrl, x, y, w, h) => cache.draw(rawCtx, dataUrl, x, y, w, h);
  return ctx;
}

function createTextMeasurer(): (text: string, font: string) => number {
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  if (measureCtx === null) {
    return (text: string, font: string) => {
      const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(font);
      const size = sizeMatch !== null ? Number(sizeMatch[1]) : 12;
      return text.length * size * 0.6;
    };
  }
  return (text: string, font: string) => {
    measureCtx.font = font;
    return measureCtx.measureText(text).width;
  };
}

function collectVisibleImageUrls(doc: ScgDocument, hiddenIds?: ReadonlySet<string>): string[] {
  const urls: string[] = [];
  for (const el of doc.elements.values()) {
    if (el.kind !== 'node' || hiddenIds?.has(el.id)) continue;
    if (!isVisibleLink(el) || !isRenderableImageNode(el)) continue;
    const url = buildContentDataUrl(el);
    if (url !== undefined) urls.push(url);
  }
  return urls;
}

/** Theme, grid, visibility, and supersampling options for browser SVG/PNG export. */
export interface GraphicExportOptions {
  readonly theme: RenderTheme;
  readonly gridStyle?: GridStyle;
  readonly hiddenIds?: ReadonlySet<string>;
  readonly preferredScale?: number;
}

/** Exports the scene as standalone 1:1 SVG XML using browser canvas font metrics for tight label bounds. */
export function exportSceneToSvgText(
  doc: ScgDocument,
  geometry: SceneGeometry,
  options: GraphicExportOptions,
): { readonly svg: string; readonly width: number; readonly height: number } {
  const measureText = createTextMeasurer();
  return renderSceneToSvg(doc, geometry, {
    theme: options.theme,
    gridStyle: options.gridStyle ?? 'none',
    ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
    measureText,
  });
}

/** Preloads embedded images and renders the scene to a HiDPI PNG `Blob` (up to 4x, safely clamped to GPU limits). */
export async function exportSceneToPngBlob(
  doc: ScgDocument,
  geometry: SceneGeometry,
  options: GraphicExportOptions,
): Promise<{ readonly blob: Blob; readonly width: number; readonly height: number; readonly scale: number }> {
  const measureLabelWidth = createTextMeasurer();
  const bounds = computeExportBounds(doc, geometry, {
    ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
    measureLabelWidth,
  });
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);

  const desiredScale = options.preferredScale ?? 4;
  const maxDim = 12288;
  const maxPixels = 80_000_000;
  const maxScaleByDim = maxDim / Math.max(width, height);
  const maxScaleByArea = Math.sqrt(maxPixels / (width * height));
  const scale = Math.max(1, Math.min(desiredScale, maxScaleByDim, maxScaleByArea));

  const cache = createCanvasImageCache();
  await cache.preload(collectVisibleImageUrls(doc, options.hiddenIds));

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const rawCtx = canvas.getContext('2d');
  if (rawCtx === null) {
    throw new Error('2D контекст холста недоступен для экспорта PNG');
  }

  const ctx = wrapCanvas2DContext(rawCtx, cache);
  const viewport: Viewport = { zoom: 1, panX: -bounds.minX, panY: -bounds.minY };
  renderScene(
    ctx,
    doc,
    geometry,
    viewport,
    { width, height, pixelRatio: scale },
    {
      theme: options.theme,
      overlay: {
        gridStyle: options.gridStyle ?? 'none',
        ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
      },
    },
  );

  try {
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b !== null ? resolve(b) : reject(new Error('Не удалось сформировать PNG-файл'))),
        'image/png',
      );
    });
    return { blob, width: canvas.width, height: canvas.height, scale };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
