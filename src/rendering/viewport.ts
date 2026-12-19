/*
 * Camera/viewport transforms between scene coordinates and CSS-pixel screen coordinates.
 */

import type { Point } from '../core/model.ts';
import type { Rect } from './geometry.ts';

/** 2D affine camera state mapping scene coordinates to CSS screen pixels (`p * zoom + pan`). */
export interface Viewport {
  readonly panX: number;
  readonly panY: number;
  readonly zoom: number;
}

/** Optional zoom clamping bounds (`minZoom` / `maxZoom`) for camera operations. */
export interface ViewportLimits {
  readonly minZoom?: number;
  readonly maxZoom?: number;
}

const DEFAULT_MIN_ZOOM = 0.1;
const DEFAULT_MAX_ZOOM = 8;

function clampZoom(zoom: number, limits: ViewportLimits = {}): number {
  const rawMin = limits.minZoom;
  const rawMax = limits.maxZoom;
  const minZoom = rawMin !== undefined && Number.isFinite(rawMin) && rawMin > 0 ? rawMin : DEFAULT_MIN_ZOOM;
  const maxZoom =
    rawMax !== undefined && Number.isFinite(rawMax) && rawMax > 0
      ? Math.max(minZoom, rawMax)
      : Math.max(minZoom, DEFAULT_MAX_ZOOM);
  if (zoom === Infinity) return maxZoom;
  if (!Number.isFinite(zoom) || zoom <= 0) return minZoom;
  return Math.min(maxZoom, Math.max(minZoom, zoom));
}

/** Creates a `Viewport` with clamped zoom (default `zoom = 1`, `pan = (0, 0)`). */
export function createViewport(init: Partial<Viewport> = {}, limits?: ViewportLimits): Viewport {
  return {
    panX: init.panX !== undefined && Number.isFinite(init.panX) ? init.panX : 0,
    panY: init.panY !== undefined && Number.isFinite(init.panY) ? init.panY : 0,
    zoom: clampZoom(init.zoom ?? 1, limits),
  };
}

/** Transforms a point from scene coordinates into CSS screen coordinates. */
export function sceneToScreen(vp: Viewport, p: Point): Point {
  return {
    x: p.x * vp.zoom + vp.panX,
    y: p.y * vp.zoom + vp.panY,
  };
}

/** Transforms a point from CSS screen coordinates into scene coordinates. */
export function screenToScene(vp: Viewport, p: Point): Point {
  if (
    !Number.isFinite(vp.zoom) ||
    vp.zoom <= 0 ||
    !Number.isFinite(vp.panX) ||
    !Number.isFinite(vp.panY) ||
    !Number.isFinite(p.x) ||
    !Number.isFinite(p.y)
  ) {
    return { x: 0, y: 0 };
  }
  return {
    x: (p.x - vp.panX) / vp.zoom,
    y: (p.y - vp.panY) / vp.zoom,
  };
}

/** Returns a new `Viewport` shifted by `(dxScreen, dyScreen)` CSS pixels. */
export function panBy(vp: Viewport, dxScreen: number, dyScreen: number): Viewport {
  if (
    !Number.isFinite(vp.panX) ||
    !Number.isFinite(vp.panY) ||
    !Number.isFinite(dxScreen) ||
    !Number.isFinite(dyScreen)
  ) {
    return vp;
  }
  const panX = vp.panX + dxScreen;
  const panY = vp.panY + dyScreen;
  if (!Number.isFinite(panX) || !Number.isFinite(panY)) return vp;
  return {
    panX,
    panY,
    zoom: vp.zoom,
  };
}

/** Scales the viewport by `factor` while keeping the scene point under `screenAnchor` stationary. */
export function zoomAt(vp: Viewport, screenAnchor: Point, factor: number, limits?: ViewportLimits): Viewport {
  if (
    !Number.isFinite(vp.zoom) ||
    vp.zoom <= 0 ||
    !Number.isFinite(vp.panX) ||
    !Number.isFinite(vp.panY) ||
    !Number.isFinite(screenAnchor.x) ||
    !Number.isFinite(screenAnchor.y) ||
    !Number.isFinite(factor) ||
    factor <= 0
  ) {
    return vp;
  }
  const nextZoom = clampZoom(vp.zoom * factor, limits);
  const sceneAnchor = screenToScene(vp, screenAnchor);
  const panX = screenAnchor.x - sceneAnchor.x * nextZoom;
  const panY = screenAnchor.y - sceneAnchor.y * nextZoom;
  if (!Number.isFinite(panX) || !Number.isFinite(panY)) return vp;
  return {
    panX,
    panY,
    zoom: nextZoom,
  };
}

/** Centers `bounds` within `[screenWidth x screenHeight]` with the given padding. */
export function fitBounds(
  bounds: Rect | null,
  screenWidth: number,
  screenHeight: number,
  padding = 40,
  limits?: ViewportLimits,
): Viewport {
  const safeW = Number.isFinite(screenWidth) ? screenWidth : 0;
  const safeH = Number.isFinite(screenHeight) ? screenHeight : 0;
  const safePad = Number.isFinite(padding) && padding >= 0 ? padding : 40;
  if (safeW <= 0 || safeH <= 0) {
    return createViewport({ panX: 0, panY: 0, zoom: 1 }, limits);
  }
  if (
    bounds === null ||
    !Number.isFinite(bounds.minX) ||
    !Number.isFinite(bounds.maxX) ||
    !Number.isFinite(bounds.minY) ||
    !Number.isFinite(bounds.maxY)
  ) {
    return createViewport({ panX: safeW / 2, panY: safeH / 2, zoom: 1 }, limits);
  }

  const loX = Math.min(bounds.minX, bounds.maxX);
  const hiX = Math.max(bounds.minX, bounds.maxX);
  const loY = Math.min(bounds.minY, bounds.maxY);
  const hiY = Math.max(bounds.minY, bounds.maxY);

  const spanX = hiX - loX;
  const spanY = hiY - loY;
  const contentW = Number.isFinite(spanX) ? Math.max(1, spanX) : Infinity;
  const contentH = Number.isFinite(spanY) ? Math.max(1, spanY) : Infinity;
  const availW = Math.max(1, safeW - safePad * 2);
  const availH = Math.max(1, safeH - safePad * 2);

  const zoom = clampZoom(Math.min(availW / contentW, availH / contentH, 1.5), limits);
  const centerX = Number.isFinite(spanX) ? loX + spanX / 2 : loX * 0.5 + hiX * 0.5;
  const centerY = Number.isFinite(spanY) ? loY + spanY / 2 : loY * 0.5 + hiY * 0.5;
  const panX = safeW / 2 - centerX * zoom;
  const panY = safeH / 2 - centerY * zoom;
  if (!Number.isFinite(centerX) || !Number.isFinite(centerY) || !Number.isFinite(panX) || !Number.isFinite(panY)) {
    return createViewport({ panX: safeW / 2, panY: safeH / 2, zoom: 1 }, limits);
  }

  return { panX, panY, zoom };
}
