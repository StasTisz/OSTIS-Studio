/*
 * Pointer, touch, hover, and stylus-priority (palm rejection) dispatcher for `EditorController`.
 * Owns the active pointer gesture state, active pen pointer id, and `TouchTracker`.
 */

import { DEFAULT_HIT_TOLERANCE_PX, hitTest } from '../rendering/hitTest.ts';
import type { RenderOverlayState } from '../rendering/renderer.ts';
import { screenToScene, type Viewport } from '../rendering/viewport.ts';
import { buildRenderOverlay, type ActiveGesture, type GestureHost } from './gestureState.ts';
import { isPanTrigger, type SpaceState } from './keyboard.ts';
import type { SelectionStore } from './selectionStore.ts';
import { continueToolGesture, finishToolGesture, startToolGesture } from './toolGestures.ts';
import { TouchTracker, type TouchHost } from './touch.ts';
import type { PointerSample, TouchMode } from './types.ts';

/** Combined host contract required by `PointerRouter` (tool gestures + Space pan state). */
export type PointerRouterHost = GestureHost & SpaceState;

/**
 * Routes pointer, touch, and hover events with stylus-priority palm rejection, delegating
 * touch bursts to `TouchTracker` and single-pointer strokes to `toolGestures.ts`.
 */
export class PointerRouter implements TouchHost {
  private readonly host: PointerRouterHost;
  private readonly selection: SelectionStore;
  private readonly multiTouchUndo: boolean;
  private readonly touchTracker: TouchTracker;
  private activePenPointerId: number | null = null;
  private gesture: ActiveGesture | null = null;

  constructor(host: PointerRouterHost, selection: SelectionStore, multiTouchUndo = true) {
    this.host = host;
    this.selection = selection;
    this.multiTouchUndo = multiTouchUndo;
    this.touchTracker = new TouchTracker(this);
  }

  getGesture(): ActiveGesture | null {
    return this.gesture;
  }

  setGesture(gesture: ActiveGesture | null): void {
    this.gesture = gesture;
  }

  /** True when a pointer gesture, active pen lock, or touch burst is currently in progress. */
  hasActiveState(): boolean {
    return this.gesture !== null || this.activePenPointerId !== null || this.touchTracker.size > 0;
  }

  /** Cancels any active gesture, pen lock, and touch tracking state (used on tool switch / doc load / reset). */
  reset(): void {
    this.gesture = null;
    this.activePenPointerId = null;
    this.touchTracker.clear();
  }

  buildOverlay(): RenderOverlayState {
    return buildRenderOverlay(
      this.gesture,
      this.selection.getSelectedIds(),
      this.selection.getHoveredId(),
      this.host.getActivePairType(),
      this.host.getViewport().zoom,
    );
  }

  onPointerDown(sample: PointerSample): void {
    // Stylus priority / palm rejection: ignore touch and mouse while pen is active, and cancel
    // ongoing touch gestures immediately if the pen touches down.
    if (sample.pointerType !== 'pen' && this.activePenPointerId !== null) return;
    if (sample.pointerType === 'pen') {
      if (this.touchTracker.size > 0) this.touchTracker.clear();
      if (this.gesture !== null && this.gesture.pointerId !== sample.pointerId) this.gesture = null;
      this.activePenPointerId = sample.pointerId;
    }

    if (sample.pointerType === 'touch') {
      this.touchTracker.down(sample);
      return;
    }

    if (isPanTrigger(this.host, sample.button)) {
      this.gesture = { mode: 'pan', pointerId: sample.pointerId, lastScreen: { x: sample.x, y: sample.y } };
      return;
    }

    startToolGesture(this.host, sample);
  }

  onPointerMove(sample: PointerSample): void {
    if (sample.pointerType !== 'pen' && this.activePenPointerId !== null) return;
    if (sample.pointerType === 'touch') {
      this.touchTracker.move(sample);
      return;
    }

    if (this.gesture === null) {
      // Passive hover highlight for mouse / hovering stylus.
      if (sample.buttons === 0) {
        const vp = this.host.getViewport();
        const hit = hitTest(
          this.host.getDocument(),
          this.host.getGeometry(),
          screenToScene(vp, { x: sample.x, y: sample.y }),
          DEFAULT_HIT_TOLERANCE_PX[sample.pointerType] / vp.zoom,
          { excludeIds: this.host.getHiddenIds() },
        );
        if (this.selection.setHoveredId(hit?.elementId ?? null)) this.host.notify();
      }
      return;
    }

    if (this.gesture.pointerId !== sample.pointerId) return;
    continueToolGesture(this.host, sample);
  }

  onPointerUp(sample: PointerSample): void {
    if (sample.pointerType === 'pen' && this.activePenPointerId === sample.pointerId) {
      this.activePenPointerId = null;
    }
    if (sample.pointerType === 'touch') {
      this.touchTracker.upOrCancel(sample, false);
      return;
    }
    if (this.gesture === null || this.gesture.pointerId !== sample.pointerId) return;
    finishToolGesture(this.host, sample);
  }

  onPointerCancel(sample: PointerSample): void {
    if (sample.pointerType === 'pen' && this.activePenPointerId === sample.pointerId) {
      this.activePenPointerId = null;
    }
    if (sample.pointerType === 'touch') {
      this.touchTracker.upOrCancel(sample, true);
      return;
    }
    if (this.gesture !== null && this.gesture.pointerId === sample.pointerId) {
      this.gesture = null;
      this.host.notify();
    }
  }

  /* --------------------------------------------------- TouchHost seam */

  getTouchMode(): TouchMode {
    return this.host.getTouchMode();
  }

  isMultiTouchUndo(): boolean {
    return this.multiTouchUndo;
  }

  getViewport(): Viewport {
    return this.host.getViewport();
  }

  setViewport(vp: Viewport): void {
    this.host.setViewport(vp);
  }

  notify(): void {
    this.host.notify();
  }

  undo(): boolean {
    return this.host.undo();
  }

  redo(): boolean {
    return this.host.redo();
  }

  startToolGesture(sample: PointerSample): void {
    startToolGesture(this.host, sample);
  }

  continueToolGesture(sample: PointerSample): void {
    continueToolGesture(this.host, sample);
  }

  finishToolGesture(sample: PointerSample): void {
    finishToolGesture(this.host, sample);
  }
}
