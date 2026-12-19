/*
 * Touch tracking: single-finger pan/draw dispatch, two-finger pinch-zoom with panning, and
 * 2/3-finger tap detection for undo/redo. Palm rejection (ignoring touch while the pen is
 * active) is decided by the controller, which owns the active pen pointer id.
 */

import type { Point } from '../core/model.ts';
import { panBy, zoomAt, type Viewport } from '../rendering/viewport.ts';
import { MULTI_TAP_MAX_DURATION_MS, MULTI_TAP_MAX_MOVE_PX, type ActiveGesture } from './gestureState.ts';
import type { PointerSample, TouchMode } from './types.ts';

interface TouchEntry {
  readonly start: Point;
  current: Point;
  readonly startTime: number;
}

interface TouchBurst {
  maxCount: number;
  startTime: number;
  maxMovePx: number;
  cancelled: boolean;
}

/** What the touch tracker needs from the controller. */
export interface TouchHost {
  getTouchMode(): TouchMode;
  isMultiTouchUndo(): boolean;
  getGesture(): ActiveGesture | null;
  setGesture(gesture: ActiveGesture | null): void;
  getViewport(): Viewport;
  setViewport(vp: Viewport): void;
  notify(): void;
  undo(): boolean;
  redo(): boolean;
  startToolGesture(sample: PointerSample): void;
  continueToolGesture(sample: PointerSample): void;
  finishToolGesture(sample: PointerSample): void;
}

/** Tracks active touch points for single-finger pan/draw, two-finger pinch-zoom, and 2/3-finger undo/redo taps. */
export class TouchTracker {
  private readonly host: TouchHost;
  private readonly activeTouches = new Map<number, TouchEntry>();
  private touchBurst: TouchBurst | null = null;

  constructor(host: TouchHost) {
    this.host = host;
  }

  /** Number of fingers currently down. */
  get size(): number {
    return this.activeTouches.size;
  }

  /** Forgets every finger (the pen just went down — palm rejection). */
  clear(): void {
    this.activeTouches.clear();
    this.touchBurst = null;
  }

  down(sample: PointerSample): void {
    // Ignore duplicate pointerdown for an already-tracked touch pointerId (IN-M7).
    if (this.activeTouches.has(sample.pointerId)) return;
    const pt = { x: sample.x, y: sample.y };
    this.activeTouches.set(sample.pointerId, { start: pt, current: pt, startTime: sample.timeStamp });

    if (this.touchBurst === null) {
      this.touchBurst = { maxCount: 1, startTime: sample.timeStamp, maxMovePx: 0, cancelled: false };
    } else if (this.activeTouches.size > this.touchBurst.maxCount) {
      this.touchBurst.maxCount = this.activeTouches.size;
    }

    if (this.activeTouches.size >= 2) {
      // Cancel any single-finger pan/draw gesture when a second finger arrives.
      this.host.setGesture(null);
      this.host.notify();
      return;
    }

    if (this.host.getTouchMode() === 'pan') {
      this.host.setGesture({ mode: 'pan', pointerId: sample.pointerId, lastScreen: pt });
    } else {
      this.host.startToolGesture(sample);
    }
  }

  move(sample: PointerSample): void {
    const entry = this.activeTouches.get(sample.pointerId);
    if (entry === undefined) return;
    const nextPt = { x: sample.x, y: sample.y };
    const distFromStart = Math.hypot(nextPt.x - entry.start.x, nextPt.y - entry.start.y);
    if (this.touchBurst !== null && distFromStart > this.touchBurst.maxMovePx) {
      this.touchBurst.maxMovePx = distFromStart;
    }

    if (this.activeTouches.size === 2) {
      const entries = [...this.activeTouches.entries()];
      const otherEntry = entries.find(([id]) => id !== sample.pointerId)?.[1];
      if (otherEntry === undefined) {
        entry.current = nextPt;
        return;
      }
      const prevA = entry.current;
      const prevB = otherEntry.current;
      const prevMid = { x: (prevA.x + prevB.x) / 2, y: (prevA.y + prevB.y) / 2 };
      const prevDist = Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y);

      entry.current = nextPt;
      const currMid = { x: (nextPt.x + prevB.x) / 2, y: (nextPt.y + prevB.y) / 2 };
      const currDist = Math.hypot(prevB.x - nextPt.x, prevB.y - nextPt.y);

      let vp = panBy(this.host.getViewport(), currMid.x - prevMid.x, currMid.y - prevMid.y);
      if (prevDist > 1 && currDist > 1) {
        vp = zoomAt(vp, currMid, currDist / prevDist);
      }
      this.host.setViewport(vp);
      return;
    }

    entry.current = nextPt;
    if (this.activeTouches.size === 1 && this.host.getGesture()?.pointerId === sample.pointerId) {
      this.host.continueToolGesture(sample);
    }
  }

  upOrCancel(sample: PointerSample, cancelled: boolean): void {
    if (cancelled && this.touchBurst !== null) {
      this.touchBurst.cancelled = true;
    }
    this.activeTouches.delete(sample.pointerId);
    if (this.host.getGesture() !== null && this.host.getGesture()?.pointerId === sample.pointerId) {
      if (cancelled) {
        this.host.setGesture(null);
        this.host.notify();
      } else {
        this.host.finishToolGesture(sample);
      }
    }

    if (this.activeTouches.size === 0) {
      const burst = this.touchBurst;
      this.touchBurst = null;
      if (
        !cancelled &&
        burst !== null &&
        !burst.cancelled &&
        this.host.isMultiTouchUndo() &&
        sample.timeStamp - burst.startTime < MULTI_TAP_MAX_DURATION_MS &&
        burst.maxMovePx < MULTI_TAP_MAX_MOVE_PX
      ) {
        if (burst.maxCount === 2) this.host.undo();
        else if (burst.maxCount === 3) this.host.redo();
      }
    }
  }
}
