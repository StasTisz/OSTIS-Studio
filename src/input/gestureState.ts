/*
 * Gesture state machine types and the seam between `EditorController` (state, history,
 * selection, notifications) and the per-tool gesture logic in `toolGestures.ts`, the touch
 * handling in `touch.ts` and the keyboard shortcuts in `keyboard.ts`.
 */

import type { Point, ScgDocument } from '../core/model.ts';
import type { ScgCommand } from '../core/history.ts';
import type { SceneGeometry } from '../rendering/geometry.ts';
import type { PointerKind } from '../core/pointer.ts';
import type { HitResult } from '../rendering/hitTest.ts';
import type { PairPreview, RenderOverlayState, StrokePreview } from '../rendering/renderer.ts';
import type { Viewport } from '../rendering/viewport.ts';
import { extractPairBendPoints } from './simplify.ts';
import type { EditorTool, TouchMode } from './types.ts';

/** Discriminated state machine of an in-progress single-pointer interaction gesture. */
export type ActiveGesture =
  | { readonly mode: 'pan'; readonly pointerId: number; lastScreen: Point }
  | {
      readonly mode: 'drag';
      readonly pointerId: number;
      readonly tappedId: string | null;
      readonly targets: readonly string[];
      readonly mergeKey: string;
      readonly startScreen: Point;
      moved: boolean;
      lastScene: Point;
    }
  | {
      readonly mode: 'vertex';
      readonly pointerId: number;
      readonly elementId: string;
      readonly pointIndex: number;
      readonly mergeKey: string;
      readonly insertOnMove: boolean;
      inserted: boolean;
      lastScene: Point;
    }
  | {
      readonly mode: 'pair';
      readonly pointerId: number;
      readonly pointerKind: PointerKind;
      readonly beginSnap: HitResult | null;
      readonly beginRawScene: Point;
      readonly strokeScene: Point[];
      endSnap: HitResult | null;
      lastScene: Point;
    }
  | {
      readonly mode: 'bus';
      readonly pointerId: number;
      readonly ownerId: string;
      readonly parentId: string;
      readonly strokeScene: Point[];
    }
  | {
      readonly mode: 'contour';
      readonly pointerId: number;
      readonly strokeScene: Point[];
    }
  | {
      readonly mode: 'eraser';
      readonly pointerId: number;
      readonly pointerKind: PointerKind;
      readonly hitIds: Set<string>;
      readonly vertexTarget?: { readonly elementId: string; readonly pointIndex: number };
    };

/**
 * What the gesture modules may do with the editor. Implemented by `EditorController`; the
 * methods match its public API plus a few internal seams (silent viewport writes, merge keys).
 */
export interface GestureHost {
  getDocument(): ScgDocument;
  getGeometry(): SceneGeometry;
  getViewport(): Viewport;
  /** Assigns the viewport and notifies subscribers (pan/pinch/wheel path). */
  setViewport(vp: Viewport): void;
  executeCommand(command: ScgCommand): void;
  notify(): void;
  fireElementTap(elementId: string, screenPoint: Point): void;

  getTool(): EditorTool;
  getTouchMode(): TouchMode;
  getActiveNodeType(): number;
  getActivePairType(): number;
  isAutoCreateNodesForPair(): boolean;

  getSelectedIds(): ReadonlySet<string>;
  getHiddenIds(): ReadonlySet<string>;
  select(ids: readonly string[]): void;
  addToSelection(id: string): void;
  removeFromSelection(id: string): void;
  toggleSelection(id: string): void;
  clearSelection(): void;

  getGesture(): ActiveGesture | null;
  setGesture(gesture: ActiveGesture | null): void;
  /** Unique coalescing key for one drag session, e.g. `drag-3` / `vertex-4`. */
  nextMergeKey(prefix: string): string;

  setTool(tool: EditorTool): void;
  undo(): boolean;
  redo(): boolean;
  deleteSelection(): boolean;
}

/** Maximum duration (ms) of a 2- or 3-finger tap recognized as undo/redo. */
export const MULTI_TAP_MAX_DURATION_MS = 300;
/** Maximum travel (screen px) per finger for a multi-finger tap gesture. */
export const MULTI_TAP_MAX_MOVE_PX = 12;
/** Minimum pointer displacement (screen px) before a press promotes to an element drag. */
export const DRAG_THRESHOLD_PX = 5;

/** Returns `true` when an in-progress gesture references any element id in `ids`. */
export function gestureReferencesAny(gesture: ActiveGesture, ids: ReadonlySet<string>): boolean {
  switch (gesture.mode) {
    case 'pan':
    case 'contour':
      return false;
    case 'drag':
      return (gesture.tappedId !== null && ids.has(gesture.tappedId)) || gesture.targets.some((id) => ids.has(id));
    case 'vertex':
      return ids.has(gesture.elementId);
    case 'pair':
      return (
        (gesture.beginSnap !== null && ids.has(gesture.beginSnap.elementId)) ||
        (gesture.endSnap !== null && ids.has(gesture.endSnap.elementId))
      );
    case 'bus':
      return ids.has(gesture.ownerId) || ids.has(gesture.parentId);
    case 'eraser':
      if (gesture.vertexTarget !== undefined && ids.has(gesture.vertexTarget.elementId)) return true;
      for (const id of gesture.hitIds) {
        if (ids.has(id)) return true;
      }
      return false;
  }
}

/** Builds the transient `RenderOverlayState` for the current gesture, selection, and hover target. */
export function buildRenderOverlay(
  gesture: ActiveGesture | null,
  selectedIds: ReadonlySet<string>,
  hoveredId: string | null,
  activePairType: number,
  zoom: number,
): RenderOverlayState {
  let snapTarget: HitResult | null = null;
  let pairPreview: PairPreview | null = null;
  let strokePreview: StrokePreview | null = null;
  let selectedOverride: ReadonlySet<string> | undefined;

  if (gesture?.mode === 'pair') {
    snapTarget = gesture.endSnap ?? gesture.beginSnap;
    const startPt = gesture.beginSnap ? gesture.beginSnap.point : gesture.beginRawScene;
    const endPt = gesture.endSnap ? gesture.endSnap.point : gesture.lastScene;
    const bends = extractPairBendPoints(gesture.strokeScene, startPt, endPt, 6 / zoom);
    pairPreview = {
      scType: activePairType,
      points: [startPt, ...bends, endPt],
    };
  } else if (gesture?.mode === 'bus') {
    strokePreview = { points: gesture.strokeScene, closed: false };
  } else if (gesture?.mode === 'contour') {
    strokePreview = { points: gesture.strokeScene, closed: true };
  } else if (gesture?.mode === 'eraser') {
    selectedOverride = new Set([...selectedIds, ...gesture.hitIds]);
  }

  return {
    selectedIds: selectedOverride ?? selectedIds,
    hoveredId,
    snapTarget,
    pairPreview,
    strokePreview,
  };
}
