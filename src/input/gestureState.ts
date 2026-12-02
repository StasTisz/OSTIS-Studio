/*
 * Gesture state machine types and the seam between `EditorController` (state, history,
 * selection, notifications) and the per-tool gesture logic in `toolGestures.ts`, the touch
 * handling in `touch.ts` and the keyboard shortcuts in `keyboard.ts`.
 */

import type { Point, ScgDocument } from '../core/model.ts';
import type { NodeTypeAlias, PairTypeAlias } from '../core/types.ts';
import type { ScgCommand } from '../core/history.ts';
import type { SceneGeometry } from '../rendering/geometry.ts';
import type { PointerKind } from '../core/pointer.ts';
import type { HitResult } from '../rendering/hitTest.ts';
import type { Viewport } from '../rendering/viewport.ts';
import type { EditorTool, TouchMode } from './types.ts';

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
  getActiveNodeType(): NodeTypeAlias;
  getActivePairType(): PairTypeAlias;
  isAutoCreateNodesForPair(): boolean;

  getSelectedIds(): ReadonlySet<string>;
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

export const MULTI_TAP_MAX_DURATION_MS = 300;
export const MULTI_TAP_MAX_MOVE_PX = 12;
export const DRAG_THRESHOLD_PX = 5;
