/*
 * Unified pointer, wheel and keyboard editor controller — the state container and dispatcher.
 *
 * Owns: the document + `CommandHistory`, camera, selection, tool settings, the active gesture
 * and subscriptions. The behaviour itself lives in sibling modules:
 * - `toolGestures.ts` — start/continue/finish of the active tool gesture (pen/mouse/touch-draw);
 * - `touch.ts` — `TouchTracker`: pinch-zoom, 1-finger modes, 2/3-finger tap undo/redo;
 * - `keyboard.ts` — shortcuts and the Space pan modifier.
 * Stylus priority (palm rejection): touch is ignored while the pen is active.
 */

import { createDeleteCommand, ApplyLayoutCommand, captureLayoutState } from '../core/commands.ts';
import { CommandHistory, type ScgCommand } from '../core/history.ts';
import type { Point, ScgDocument } from '../core/model.ts';
import type { NodeTypeAlias, PairTypeAlias } from '../core/types.ts';
import { buildSceneGeometry, type SceneGeometry } from '../rendering/geometry.ts';
import { computeScgLayout } from '../rendering/layout/index.ts';
import { DEFAULT_HIT_TOLERANCE_PX, hitTest } from '../rendering/hitTest.ts';
import type { PairPreview, RenderOverlayState, StrokePreview } from '../rendering/renderer.ts';
import { createViewport, fitBounds, screenToScene, zoomAt, type Viewport } from '../rendering/viewport.ts';
import { extractPairBendPoints } from './simplify.ts';
import { type ActiveGesture, type GestureHost } from './gestureState.ts';
import { handleKeyDown, handleKeyUp, isPanTrigger, type SpaceState } from './keyboard.ts';
import { continueToolGesture, finishToolGesture, startToolGesture } from './toolGestures.ts';
import { TouchTracker, type TouchHost } from './touch.ts';
import type { EditorControllerOptions, EditorTool, KeySample, PointerSample, TouchMode, WheelSample } from './types.ts';

export class EditorController implements GestureHost, TouchHost, SpaceState {
  private doc: ScgDocument;
  private history: CommandHistory;
  private viewport: Viewport;
  private surfaceWidth: number;
  private surfaceHeight: number;

  private tool: EditorTool;
  private touchMode: TouchMode;
  private activeNodeType: NodeTypeAlias;
  private activePairType: PairTypeAlias;
  private autoCreateNodesForPair: boolean;
  private multiTouchUndo: boolean;

  private docRevision = 0;
  private cachedRevision = -1;
  private cachedGeometry: SceneGeometry | null = null;

  private readonly selectedIds = new Set<string>();
  private hoveredId: string | null = null;
  private spacePressed = false;

  private activePenPointerId: number | null = null;
  private gesture: ActiveGesture | null = null;
  private dragCounter = 0;

  private readonly touchTracker: TouchTracker;

  private readonly listeners = new Set<() => void>();
  private readonly tapListeners = new Set<(elementId: string, screenPoint: Point) => void>();

  constructor(doc: ScgDocument, options: EditorControllerOptions = {}) {
    this.doc = doc;
    this.history = new CommandHistory(doc);
    this.viewport = options.viewport ?? createViewport();
    this.surfaceWidth = options.surfaceWidth ?? 1280;
    this.surfaceHeight = options.surfaceHeight ?? 800;
    this.tool = options.tool ?? 'select';
    this.touchMode = options.touchMode ?? 'draw';
    this.activeNodeType = options.activeNodeType ?? 'node/const/general';
    this.activePairType = options.activePairType ?? 'pair/const/pos/perm/orient/accessory';
    this.autoCreateNodesForPair = options.autoCreateNodesForPair ?? true;
    this.multiTouchUndo = options.multiTouchUndo ?? true;
    this.touchTracker = new TouchTracker(this);
  }

  /* --------------------------------------------------- state accessors */

  getDocument(): ScgDocument {
    return this.doc;
  }

  getHistory(): CommandHistory {
    return this.history;
  }

  getViewport(): Viewport {
    return this.viewport;
  }

  getGeometry(): SceneGeometry {
    if (this.cachedGeometry === null || this.cachedRevision !== this.docRevision) {
      this.cachedGeometry = buildSceneGeometry(this.doc);
      this.cachedRevision = this.docRevision;
    }
    return this.cachedGeometry;
  }

  /** Revision of the document; grows with every applied command (undo/redo included). */
  getRevision(): number {
    return this.docRevision;
  }

  getSelectedIds(): ReadonlySet<string> {
    return this.selectedIds;
  }

  getTool(): EditorTool {
    return this.tool;
  }

  setTool(tool: EditorTool): void {
    if (this.tool === tool) return;
    this.gesture = null;
    this.tool = tool;
    this.notify();
  }

  getTouchMode(): TouchMode {
    return this.touchMode;
  }

  setTouchMode(mode: TouchMode): void {
    if (this.touchMode === mode) return;
    this.touchMode = mode;
    this.notify();
  }

  getActiveNodeType(): NodeTypeAlias {
    return this.activeNodeType;
  }

  setActiveNodeType(type: NodeTypeAlias): void {
    this.activeNodeType = type;
    this.notify();
  }

  getActivePairType(): PairTypeAlias {
    return this.activePairType;
  }

  setActivePairType(type: PairTypeAlias): void {
    this.activePairType = type;
    this.notify();
  }

  setSurfaceSize(width: number, height: number): void {
    this.surfaceWidth = width;
    this.surfaceHeight = height;
  }

  setViewport(vp: Viewport): void {
    this.viewport = vp;
    this.notify();
  }

  fitToDocument(padding = 48): void {
    this.viewport = fitBounds(this.getGeometry().bounds, this.surfaceWidth, this.surfaceHeight, padding);
    this.notify();
  }

  loadDocument(doc: ScgDocument, fit = true): void {
    this.doc = doc;
    this.history = new CommandHistory(doc);
    this.selectedIds.clear();
    this.hoveredId = null;
    this.gesture = null;
    this.activePenPointerId = null;
    this.touchTracker.clear();
    this.docRevision++;
    if (fit) {
      this.viewport = fitBounds(this.getGeometry().bounds, this.surfaceWidth, this.surfaceHeight, 48);
    }
    this.notify();
  }

  select(ids: readonly string[]): void {
    this.selectedIds.clear();
    for (const id of ids) {
      if (this.doc.elements.has(id)) this.selectedIds.add(id);
    }
    this.notify();
  }

  addToSelection(id: string): void {
    if (this.doc.elements.has(id)) this.selectedIds.add(id);
  }

  removeFromSelection(id: string): void {
    this.selectedIds.delete(id);
  }

  toggleSelection(id: string): void {
    if (this.selectedIds.has(id)) this.selectedIds.delete(id);
    else this.selectedIds.add(id);
  }

  clearSelection(): void {
    if (this.selectedIds.size === 0) return;
    this.selectedIds.clear();
    this.notify();
  }

  executeCommand(command: ScgCommand): void {
    this.history.execute(command);
    this.pruneMissingSelection();
    this.docRevision++;
    this.notify();
  }

  undo(): boolean {
    if (!this.history.undo()) return false;
    this.pruneMissingSelection();
    this.docRevision++;
    this.notify();
    return true;
  }

  redo(): boolean {
    if (!this.history.redo()) return false;
    this.pruneMissingSelection();
    this.docRevision++;
    this.notify();
    return true;
  }

  deleteSelection(): boolean {
    const ids = [...this.selectedIds].filter((id) => this.doc.elements.has(id));
    if (ids.length === 0) return false;
    this.executeCommand(createDeleteCommand(this.doc, ids));
    this.selectedIds.clear();
    this.notify();
    return true;
  }

  applyAutoLayout(): void {
    if (this.doc.elements.size === 0) return;
    const before = captureLayoutState(this.doc);
    const after = computeScgLayout(this.doc);
    this.executeCommand(new ApplyLayoutCommand(after, before));
    this.fitToDocument();
  }

  getOverlay(): RenderOverlayState {
    let snapTarget: ReturnType<typeof hitTest> = null;
    let pairPreview: PairPreview | null = null;
    let strokePreview: StrokePreview | null = null;
    let selectedOverride: ReadonlySet<string> | undefined;

    if (this.gesture?.mode === 'pair') {
      snapTarget = this.gesture.endSnap ?? this.gesture.beginSnap;
      const startPt = this.gesture.beginSnap ? this.gesture.beginSnap.point : this.gesture.beginRawScene;
      const endPt = this.gesture.endSnap ? this.gesture.endSnap.point : this.gesture.lastScene;
      const bends = extractPairBendPoints(this.gesture.strokeScene, startPt, endPt, 6 / this.viewport.zoom);
      pairPreview = {
        type: this.activePairType,
        points: [startPt, ...bends, endPt],
      };
    } else if (this.gesture?.mode === 'bus') {
      strokePreview = { points: this.gesture.strokeScene, closed: false };
    } else if (this.gesture?.mode === 'contour') {
      strokePreview = { points: this.gesture.strokeScene, closed: true };
    } else if (this.gesture?.mode === 'eraser') {
      selectedOverride = new Set([...this.selectedIds, ...this.gesture.hitIds]);
    }

    return {
      selectedIds: selectedOverride ?? this.selectedIds,
      hoveredId: this.hoveredId,
      snapTarget,
      pairPreview,
      strokePreview,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onElementTap(listener: (elementId: string, screenPoint: Point) => void): () => void {
    this.tapListeners.add(listener);
    return () => {
      this.tapListeners.delete(listener);
    };
  }

  /* --------------------------------------------------- pointer events */

  onPointerDown(sample: PointerSample): void {
    // Stylus priority / palm rejection: ignore touch while pen is active, and cancel
    // ongoing touch gestures immediately if the pen touches down.
    if (sample.pointerType === 'touch' && this.activePenPointerId !== null) return;
    if (sample.pointerType === 'pen') {
      if (this.touchTracker.size > 0) {
        this.touchTracker.clear();
      }
      if (this.gesture !== null && this.gesture.pointerId !== sample.pointerId) {
        this.gesture = null;
      }
      this.activePenPointerId = sample.pointerId;
    }

    if (sample.pointerType === 'touch') {
      this.touchTracker.down(sample);
      return;
    }

    if (isPanTrigger(this, sample.button)) {
      this.gesture = { mode: 'pan', pointerId: sample.pointerId, lastScreen: { x: sample.x, y: sample.y } };
      return;
    }

    startToolGesture(this, sample);
  }

  onPointerMove(sample: PointerSample): void {
    if (sample.pointerType === 'touch' && this.activePenPointerId !== null) return;

    if (sample.pointerType === 'touch') {
      this.touchTracker.move(sample);
      return;
    }

    if (this.gesture === null) {
      // Passive hover highlight for mouse / hovering stylus.
      if (sample.buttons === 0) {
        const hit = hitTest(
          this.doc,
          this.getGeometry(),
          screenToScene(this.viewport, { x: sample.x, y: sample.y }),
          DEFAULT_HIT_TOLERANCE_PX[sample.pointerType] / this.viewport.zoom,
        );
        const nextHover = hit?.elementId ?? null;
        if (nextHover !== this.hoveredId) {
          this.hoveredId = nextHover;
          this.notify();
        }
      }
      return;
    }

    if (this.gesture.pointerId !== sample.pointerId) return;
    continueToolGesture(this, sample);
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
    finishToolGesture(this, sample);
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
      this.notify();
    }
  }

  onWheel(sample: WheelSample): void {
    const factor = Math.exp(-sample.deltaY * 0.0015);
    this.viewport = zoomAt(this.viewport, { x: sample.x, y: sample.y }, factor);
    this.notify();
  }

  onKeyDown(sample: KeySample): boolean {
    return handleKeyDown(this, sample);
  }

  onKeyUp(sample: KeySample): void {
    handleKeyUp(this, sample);
  }

  /* --------------------------------------------------- GestureHost seam */

  isSpacePressed(): boolean {
    return this.spacePressed;
  }

  setSpacePressed(pressed: boolean): void {
    this.spacePressed = pressed;
  }

  isAutoCreateNodesForPair(): boolean {
    return this.autoCreateNodesForPair;
  }

  isMultiTouchUndo(): boolean {
    return this.multiTouchUndo;
  }

  getGesture(): ActiveGesture | null {
    return this.gesture;
  }

  setGesture(gesture: ActiveGesture | null): void {
    this.gesture = gesture;
  }

  nextMergeKey(prefix: string): string {
    return `${prefix}-${++this.dragCounter}`;
  }

  fireElementTap(elementId: string, screenPoint: Point): void {
    for (const listener of this.tapListeners) listener(elementId, screenPoint);
  }

  notify(): void {
    for (const listener of this.listeners) listener();
  }

  /* --------------------------------------------------- TouchHost seam */

  startToolGesture(sample: PointerSample): void {
    startToolGesture(this, sample);
  }

  continueToolGesture(sample: PointerSample): void {
    continueToolGesture(this, sample);
  }

  finishToolGesture(sample: PointerSample): void {
    finishToolGesture(this, sample);
  }

  /* --------------------------------------------------- private helpers */

  private pruneMissingSelection(): void {
    for (const id of [...this.selectedIds]) {
      if (!this.doc.elements.has(id)) this.selectedIds.delete(id);
    }
  }
}
