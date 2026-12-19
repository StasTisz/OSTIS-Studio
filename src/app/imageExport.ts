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
  readonly preloadCleanups: Set<() => void>;
}

/** Asynchronous `HTMLImageElement` cache for rendering embedded `image/*` `sc-link` cards on Canvas 2D. */
export interface CanvasImageCache {
  draw(rawCtx: CanvasRenderingContext2D, dataUrl: string, x: number, y: number, w: number, h: number): boolean;
  preload(dataUrls: Iterable<string>): Promise<void>;
  dispose(): void;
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

const DEFAULT_IMAGE_CACHE_MAX_ENTRIES = 64;

/** Creates a bounded LRU browser `CanvasImageCache`, invoking `onLoad` whenever a newly decoded image finishes loading. */
export function createCanvasImageCache(
  onLoad?: () => void,
  maxEntries = DEFAULT_IMAGE_CACHE_MAX_ENTRIES,
): CanvasImageCache {
  const limit =
    Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.floor(maxEntries) : DEFAULT_IMAGE_CACHE_MAX_ENTRIES;
  const cache = new Map<string, CachedImageEntry>();
  const pendingCleanups = new Set<() => void>();
  let disposed = false;

  const detachEntry = (entry: CachedImageEntry): void => {
    entry.img.onload = null;
    entry.img.onerror = null;
    for (const finish of [...entry.preloadCleanups]) finish();
    entry.preloadCleanups.clear();
  };

  const loadEntry = (dataUrl: string): CachedImageEntry => {
    const existing = cache.get(dataUrl);
    if (existing !== undefined) {
      cache.delete(dataUrl);
      cache.set(dataUrl, existing);
      return existing;
    }
    while (cache.size >= limit) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestEntry = cache.get(oldestKey);
      if (oldestEntry !== undefined) detachEntry(oldestEntry);
      cache.delete(oldestKey);
    }
    const img = new Image();
    const entry: CachedImageEntry = { img, status: 'loading', preloadCleanups: new Set() };
    cache.set(dataUrl, entry);
    img.onload = () => {
      if (disposed) return;
      entry.status = img.naturalWidth > 0 ? 'ready' : 'error';
      if (entry.status === 'ready') onLoad?.();
    };
    img.onerror = () => {
      if (disposed) return;
      entry.status = 'error';
    };
    img.src = dataUrl;
    if (img.complete) {
      entry.status = img.naturalWidth > 0 ? 'ready' : 'error';
    }
    return entry;
  };

  return {
    draw(rawCtx, dataUrl, x, y, w, h) {
      if (disposed) return false;
      const entry = loadEntry(dataUrl);
      if (entry.status !== 'ready') return false;
      try {
        drawContainedImage(rawCtx, entry.img, x, y, w, h);
        return true;
      } catch (err) {
        void err;
        entry.status = 'error';
        return false;
      }
    },
    async preload(dataUrls) {
      if (disposed) return;
      const pending: Promise<void>[] = [];
      for (const url of dataUrls) {
        if (disposed) break;
        const entry = loadEntry(url);
        if (entry.status !== 'loading') continue;
        pending.push(
          new Promise<void>((resolve) => {
            let settled = false;
            const finish = (): void => {
              if (settled) return;
              settled = true;
              pendingCleanups.delete(finish);
              entry.preloadCleanups.delete(finish);
              entry.img.removeEventListener('load', finish);
              entry.img.removeEventListener('error', finish);
              resolve();
            };
            pendingCleanups.add(finish);
            entry.preloadCleanups.add(finish);
            entry.img.addEventListener('load', finish, { once: true });
            entry.img.addEventListener('error', finish, { once: true });
          }),
        );
      }
      if (pending.length > 0) await Promise.all(pending);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const finish of [...pendingCleanups]) finish();
      pendingCleanups.clear();
      for (const entry of cache.values()) detachEntry(entry);
      cache.clear();
    },
  };
}

/** Wraps a browser `CanvasRenderingContext2D` without mutating it, exposing `drawDataImage` backed by `cache`. */
export function wrapCanvas2DContext(rawCtx: CanvasRenderingContext2D, cache: CanvasImageCache): Canvas2DContext {
  const drawDataImage = (dataUrl: string, x: number, y: number, w: number, h: number): boolean =>
    cache.draw(rawCtx, dataUrl, x, y, w, h);
  return new Proxy(rawCtx as unknown as Canvas2DContext, {
    get(target, prop) {
      if (prop === 'drawDataImage') return drawDataImage;
      const value = Reflect.get(target, prop, rawCtx);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(rawCtx) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, rawCtx);
    },
  });
}

interface TextMeasurerHandle {
  readonly measureText: (text: string, font: string) => number;
  dispose(): void;
}

function createTextMeasurer(): TextMeasurerHandle {
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const dispose = (): void => {
    measureCanvas.width = 0;
    measureCanvas.height = 0;
  };
  if (measureCtx === null) {
    dispose();
    return {
      measureText: (text: string, font: string) => {
        const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(font);
        const size = sizeMatch !== null ? Number(sizeMatch[1]) : 12;
        return text.length * size * 0.6;
      },
      dispose,
    };
  }
  return {
    measureText: (text: string, font: string) => {
      measureCtx.font = font;
      return measureCtx.measureText(text).width;
    },
    dispose,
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
  const measurer = createTextMeasurer();
  try {
    return renderSceneToSvg(doc, geometry, {
      theme: options.theme,
      gridStyle: options.gridStyle ?? 'none',
      ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
      measureText: measurer.measureText,
    });
  } finally {
    measurer.dispose();
  }
}

/** Preloads embedded images and renders the scene to a HiDPI PNG `Blob` (up to 4x, safely clamped to GPU limits). */
export async function exportSceneToPngBlob(
  doc: ScgDocument,
  geometry: SceneGeometry,
  options: GraphicExportOptions,
): Promise<{ readonly blob: Blob; readonly width: number; readonly height: number; readonly scale: number }> {
  const measurer = createTextMeasurer();
  let bounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
  try {
    bounds = computeExportBounds(doc, geometry, {
      ...(options.hiddenIds !== undefined ? { hiddenIds: options.hiddenIds } : {}),
      measureLabelWidth: measurer.measureText,
    });
  } finally {
    measurer.dispose();
  }

  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);

  const rawPreferred = options.preferredScale;
  const desiredScale =
    rawPreferred !== undefined && Number.isFinite(rawPreferred) && rawPreferred > 0 ? rawPreferred : 4;
  const maxDim = 12288;
  const maxPixels = 80_000_000;
  const maxScaleByDim = maxDim / Math.max(width, height);
  // Compute sqrt(maxPixels / (width * height)) without intermediate width * height overflow.
  const maxScaleByArea = Math.sqrt(maxPixels / width) / Math.sqrt(height);
  const rawScale = Math.min(desiredScale, maxScaleByDim, maxScaleByArea);
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1e-9;

  const imageUrls = collectVisibleImageUrls(doc, options.hiddenIds);
  const cache = createCanvasImageCache(undefined, Math.max(DEFAULT_IMAGE_CACHE_MAX_ENTRIES, imageUrls.length));
  const canvas = document.createElement('canvas');
  try {
    await cache.preload(imageUrls);

    let pixelWidth = Math.max(1, Math.min(maxDim, Math.floor(width * scale + 1e-6)));
    let pixelHeight = Math.max(1, Math.min(maxDim, Math.floor(height * scale + 1e-6)));
    if (pixelWidth * pixelHeight > maxPixels) {
      const shrink = Math.sqrt(maxPixels / (pixelWidth * pixelHeight));
      pixelWidth = Math.max(1, Math.floor(pixelWidth * shrink));
      pixelHeight = Math.max(1, Math.floor(pixelHeight * shrink));
    }
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;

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
    cache.dispose();
  }
}
