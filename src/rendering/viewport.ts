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
  const minZoom = limits.minZoom ?? DEFAULT_MIN_ZOOM;
  const maxZoom = limits.maxZoom ?? DEFAULT_MAX_ZOOM;
  if (!Number.isFinite(zoom) || zoom <= 0) return minZoom;
  return Math.min(maxZoom, Math.max(minZoom, zoom));
}

/** Creates a `Viewport` with clamped zoom (default `zoom = 1`, `pan = (0, 0)`). */
export function createViewport(init: Partial<Viewport> = {}, limits?: ViewportLimits): Viewport {
  return {
    panX: init.panX ?? 0,
    panY: init.panY ?? 0,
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
  return {
    x: (p.x - vp.panX) / vp.zoom,
    y: (p.y - vp.panY) / vp.zoom,
  };
}

/** Returns a new `Viewport` shifted by `(dxScreen, dyScreen)` CSS pixels. */
export function panBy(vp: Viewport, dxScreen: number, dyScreen: number): Viewport {
  return {
    panX: vp.panX + dxScreen,
    panY: vp.panY + dyScreen,
    zoom: vp.zoom,
  };
}

/** Scales the viewport by `factor` while keeping the scene point under `screenAnchor` stationary. */
export function zoomAt(vp: Viewport, screenAnchor: Point, factor: number, limits?: ViewportLimits): Viewport {
  const nextZoom = clampZoom(vp.zoom * factor, limits);
  const sceneAnchor = screenToScene(vp, screenAnchor);
  return {
    panX: screenAnchor.x - sceneAnchor.x * nextZoom,
    panY: screenAnchor.y - sceneAnchor.y * nextZoom,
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
  if (bounds === null || screenWidth <= 0 || screenHeight <= 0) {
    return createViewport({ panX: screenWidth / 2, panY: screenHeight / 2, zoom: 1 }, limits);
  }

  const contentW = Math.max(1, bounds.maxX - bounds.minX);
  const contentH = Math.max(1, bounds.maxY - bounds.minY);
  const availW = Math.max(1, screenWidth - padding * 2);
  const availH = Math.max(1, screenHeight - padding * 2);

  const zoom = clampZoom(Math.min(availW / contentW, availH / contentH, 1.5), limits);
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;

  return {
    panX: screenWidth / 2 - centerX * zoom,
    panY: screenHeight / 2 - centerY * zoom,
    zoom,
  };
}
