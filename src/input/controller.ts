/*
 * Unified editor controller — thin Facade/Coordinator over `DocumentSessionStore`,
 * `SelectionStore`, `ViewportStore`, `GeometryCache`, `PointerRouter`, and `keyboard.ts`.
 */

import { ApplyLayoutCommand, captureLayoutState, createDeleteCommand } from '../core/commands.ts';
import type { CommandHistory, ScgCommand } from '../core/history.ts';
import type { Point, ScgDocument } from '../core/model.ts';
import type { ScAddr, ScMemoryDelta } from '../core/ostisBoundary.ts';
import { ScType } from '../core/types.ts';
import type { SceneGeometry } from '../rendering/geometry.ts';
import { computeScgLayout } from '../rendering/layout/index.ts';
import type { RenderOverlayState } from '../rendering/renderer.ts';
import type { Viewport } from '../rendering/viewport.ts';
import {
  DocumentSessionStore,
  type ApplyExternalDeltaOptions,
  type ExternalDeltaResult,
} from './documentSessionStore.ts';
import { GeometryCache } from './geometryCache.ts';
import { gestureReferencesAny, type ActiveGesture } from './gestureState.ts';
import { handleKeyDown, handleKeyUp } from './keyboard.ts';
import { PointerRouter, type PointerRouterHost } from './pointerRouter.ts';
import { SelectionStore } from './selectionStore.ts';
import type { EditorControllerOptions, EditorTool, KeySample, PointerSample, TouchMode, WheelSample } from './types.ts';
import { ViewportStore } from './viewportStore.ts';

/**
 * Headless Facade/Coordinator orchestrating document editing, undo/redo, selection,
 * viewport transforms, geometry caching, pointer/touch/keyboard gestures, and Stage 2 live deltas.
 */
export class EditorController implements PointerRouterHost {
  private readonly session: DocumentSessionStore;
  private readonly selection = new SelectionStore();
  private readonly viewportStore: ViewportStore;
  private readonly geometryCache = new GeometryCache();
  private readonly pointerRouter: PointerRouter;
  private tool: EditorTool;
  private touchMode: TouchMode;
  private activeNodeType: number;
  private activePairType: number;
  private readonly autoCreateNodesForPair: boolean;
  private spacePressed = false;
  private dragCounter = 0;
  private readonly listeners = new Set<() => void>();
  private readonly tapListeners = new Set<(elementId: string, screenPoint: Point) => void>();

  constructor(doc: ScgDocument, options: EditorControllerOptions = {}) {
    this.session = new DocumentSessionStore(doc);
    this.viewportStore = new ViewportStore(options.viewport, options.surfaceWidth, options.surfaceHeight);
    this.tool = options.tool ?? 'select';
    this.touchMode = options.touchMode ?? 'draw';
    this.activeNodeType = options.activeNodeType ?? ScType.ConstNode.value;
    this.activePairType = options.activePairType ?? ScType.ConstPermPosArc.value;
    this.autoCreateNodesForPair = options.autoCreateNodesForPair ?? true;
    this.pointerRouter = new PointerRouter(this, this.selection, options.multiTouchUndo ?? true);
  }

  getSession(): DocumentSessionStore {
    return this.session;
  }
  getDocument(): ScgDocument {
    return this.session.getDocument();
  }
  getHistory(): CommandHistory {
    return this.session.getHistory();
  }
  /** Monotonic revision incremented on every command, undo/redo, load, or external delta. */
  getRevision(): number {
    return this.session.getRevision();
  }
  getViewport(): Viewport {
    return this.viewportStore.getViewport();
  }
  getGeometry(): SceneGeometry {
    return this.geometryCache.get(this.session.getDocument(), this.session.getRevision());
  }
  getSelectedIds(): ReadonlySet<string> {
    return this.selection.getSelectedIds();
  }
  getTool(): EditorTool {
    return this.tool;
  }
  setTool(tool: EditorTool): void {
    if (this.tool === tool) return;
    this.pointerRouter.setGesture(null);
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
  getActiveNodeType(): number {
    return this.activeNodeType;
  }
  setActiveNodeType(scType: number): void {
    this.activeNodeType = scType;
    this.notify();
  }
  getActivePairType(): number {
    return this.activePairType;
  }
  setActivePairType(scType: number): void {
    this.activePairType = scType;
    this.notify();
  }
  setSurfaceSize(width: number, height: number): void {
    this.viewportStore.setSurfaceSize(width, height);
  }
  setViewport(vp: Viewport): void {
    this.viewportStore.setViewport(vp);
    this.notify();
  }
  fitToDocument(padding = 48): void {
    this.viewportStore.fitBounds(this.getGeometry().bounds, padding);
    this.notify();
  }

  loadDocument(doc: ScgDocument, fit = true): void {
    this.session.loadDocument(doc);
    this.selection.clearAll();
    this.pointerRouter.reset();
    if (fit) this.viewportStore.fitBounds(this.getGeometry().bounds, 48);
    this.notify();
  }
  executeCommand(command: ScgCommand): void {
    this.session.executeCommand(command);
    this.pruneMissingSelection();
    this.notify();
  }
  undo(): boolean {
    if (!this.session.undo()) return false;
    this.pruneMissingSelection();
    this.notify();
    return true;
  }
  redo(): boolean {
    if (!this.session.redo()) return false;
    this.pruneMissingSelection();
    this.notify();
    return true;
  }
  bindScAddrs(assigned: ReadonlyMap<string, ScAddr>): number {
    const count = this.session.bindScAddrs(assigned);
    if (count > 0) this.notify();
    return count;
  }
  unbindScAddrs(elementIds?: Iterable<string>): number {
    const count = this.session.unbindScAddrs(elementIds);
    if (count > 0) this.notify();
    return count;
  }
  applyExternalDelta(delta: ScMemoryDelta, options?: ApplyExternalDeltaOptions): ExternalDeltaResult {
    const result = this.session.applyExternalDelta(delta, options);
    if (result.changed) {
      if (result.deletedIds.length > 0) {
        const activeGesture = this.pointerRouter.getGesture();
        if (activeGesture !== null && gestureReferencesAny(activeGesture, new Set(result.deletedIds))) {
          this.pointerRouter.setGesture(null);
        }
      }
      this.pruneMissingSelection();
      this.notify();
    }
    return result;
  }

  select(ids: readonly string[]): void {
    const elements = this.session.getDocument().elements;
    this.selection.select(ids, (id) => elements.has(id));
    this.notify();
  }
  addToSelection(id: string): void {
    if (this.session.getDocument().elements.has(id)) this.selection.add(id);
  }
  removeFromSelection(id: string): void {
    this.selection.remove(id);
  }
  toggleSelection(id: string): void {
    if (this.selection.getSelectedIds().has(id)) this.selection.remove(id);
    else if (this.session.getDocument().elements.has(id)) this.selection.add(id);
  }
  clearSelection(): void {
    if (this.selection.clear()) this.notify();
  }
  deleteSelection(): boolean {
    const doc = this.session.getDocument();
    const ids = [...this.selection.getSelectedIds()].filter((id) => doc.elements.has(id));
    if (ids.length === 0) return false;
    this.executeCommand(createDeleteCommand(doc, ids));
    this.selection.clear();
    this.notify();
    return true;
  }
  applyAutoLayout(): void {
    const doc = this.session.getDocument();
    if (doc.elements.size === 0) return;
    const before = captureLayoutState(doc);
    const after = computeScgLayout(doc);
    this.executeCommand(new ApplyLayoutCommand(after, before));
    this.fitToDocument();
  }
  getOverlay(): RenderOverlayState {
    return this.pointerRouter.buildOverlay();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  onElementTap(listener: (elementId: string, screenPoint: Point) => void): () => void {
    this.tapListeners.add(listener);
    return () => void this.tapListeners.delete(listener);
  }

  onPointerDown(sample: PointerSample): void {
    this.pointerRouter.onPointerDown(sample);
  }
  onPointerMove(sample: PointerSample): void {
    this.pointerRouter.onPointerMove(sample);
  }
  onPointerUp(sample: PointerSample): void {
    this.pointerRouter.onPointerUp(sample);
  }
  onPointerCancel(sample: PointerSample): void {
    this.pointerRouter.onPointerCancel(sample);
  }
  onWheel(sample: WheelSample): void {
    this.viewportStore.zoomAt({ x: sample.x, y: sample.y }, Math.exp(-sample.deltaY * 0.0015));
    this.notify();
  }
  onKeyDown(sample: KeySample): boolean {
    return handleKeyDown(this, sample);
  }
  onKeyUp(sample: KeySample): void {
    handleKeyUp(this, sample);
  }

  isSpacePressed(): boolean {
    return this.spacePressed;
  }
  setSpacePressed(pressed: boolean): void {
    this.spacePressed = pressed;
  }
  isAutoCreateNodesForPair(): boolean {
    return this.autoCreateNodesForPair;
  }
  getGesture(): ActiveGesture | null {
    return this.pointerRouter.getGesture();
  }
  setGesture(gesture: ActiveGesture | null): void {
    this.pointerRouter.setGesture(gesture);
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
  private pruneMissingSelection(): void {
    const elements = this.session.getDocument().elements;
    this.selection.prune((id) => elements.has(id));
  }
}
