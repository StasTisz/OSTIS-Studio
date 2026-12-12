/*
 * Headless camera/viewport state store: owns `Viewport` and surface dimensions,
 * delegating math to pure functions in `src/rendering/viewport.ts`.
 */

import type { Point } from '../core/model.ts';
import type { Rect } from '../rendering/geometry.ts';
import { createViewport, fitBounds, panBy, screenToScene, zoomAt, type Viewport } from '../rendering/viewport.ts';

/** Headless camera store holding the active `Viewport` transform and canvas surface dimensions. */
export class ViewportStore {
  private viewport: Viewport;
  private surfaceWidth: number;
  private surfaceHeight: number;

  constructor(viewport?: Viewport, surfaceWidth = 1280, surfaceHeight = 800) {
    this.viewport = viewport ?? createViewport();
    this.surfaceWidth = surfaceWidth;
    this.surfaceHeight = surfaceHeight;
  }

  getViewport(): Viewport {
    return this.viewport;
  }

  setViewport(vp: Viewport): void {
    this.viewport = vp;
  }

  getSurfaceSize(): { readonly width: number; readonly height: number } {
    return { width: this.surfaceWidth, height: this.surfaceHeight };
  }

  setSurfaceSize(width: number, height: number): void {
    this.surfaceWidth = width;
    this.surfaceHeight = height;
  }

  panBy(dxScreen: number, dyScreen: number): Viewport {
    this.viewport = panBy(this.viewport, dxScreen, dyScreen);
    return this.viewport;
  }

  zoomAt(screenAnchor: Point, factor: number): Viewport {
    this.viewport = zoomAt(this.viewport, screenAnchor, factor);
    return this.viewport;
  }

  fitBounds(bounds: Rect | null, padding = 48): Viewport {
    this.viewport = fitBounds(bounds, this.surfaceWidth, this.surfaceHeight, padding);
    return this.viewport;
  }

  screenToScene(screenPoint: Point): Point {
    return screenToScene(this.viewport, screenPoint);
  }
}
