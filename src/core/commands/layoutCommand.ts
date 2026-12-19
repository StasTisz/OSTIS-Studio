/*
 * Batch layout state snapshot and undoable `ApplyLayoutCommand` (auto-layout).
 */

import type { ScgCommand } from '../history.ts';
import type { Point, ScgDocument } from '../model.ts';
import { assertFinitePoint, assertValidDot } from './shared.ts';

/** Immutable snapshot of scene positions and vertex shapes across an entire `ScgDocument`. */
export interface LayoutState {
  readonly nodePositions: ReadonlyMap<string, Point>;
  readonly pairShapes: ReadonlyMap<
    string,
    { readonly points: readonly Point[]; readonly beginDot: number; readonly endDot: number }
  >;
  readonly busPoints: ReadonlyMap<string, readonly Point[]>;
  readonly contourPoints: ReadonlyMap<string, readonly Point[]>;
}

/** Captures a deep snapshot of all node positions, pair shapes, buses, and contours. */
export function captureLayoutState(doc: ScgDocument): LayoutState {
  const nodePositions = new Map<string, Point>();
  const pairShapes = new Map<string, { points: Point[]; beginDot: number; endDot: number }>();
  const busPoints = new Map<string, Point[]>();
  const contourPoints = new Map<string, Point[]>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      nodePositions.set(el.id, { x: el.pos.x, y: el.pos.y });
    } else if (el.kind === 'pair') {
      pairShapes.set(el.id, {
        points: el.points.map((p) => ({ x: p.x, y: p.y })),
        beginDot: el.beginDot,
        endDot: el.endDot,
      });
    } else if (el.kind === 'bus') {
      busPoints.set(
        el.id,
        el.points.map((p) => ({ x: p.x, y: p.y })),
      );
    } else {
      contourPoints.set(
        el.id,
        el.points.map((p) => ({ x: p.x, y: p.y })),
      );
    }
  }
  return { nodePositions, pairShapes, busPoints, contourPoints };
}

function validateAndCloneLayoutState(state: LayoutState): LayoutState {
  const nodePositions = new Map<string, Point>();
  for (const [id, pos] of state.nodePositions) {
    assertFinitePoint(pos, `Layout node "${id}"`);
    nodePositions.set(id, { x: pos.x, y: pos.y });
  }

  const pairShapes = new Map<string, { points: Point[]; beginDot: number; endDot: number }>();
  for (const [id, shape] of state.pairShapes) {
    assertValidDot(shape.beginDot, `Layout pair "${id}" beginDot`);
    assertValidDot(shape.endDot, `Layout pair "${id}" endDot`);
    const points = shape.points.map((p, i) => {
      assertFinitePoint(p, `Layout pair "${id}" point[${i}]`);
      return { x: p.x, y: p.y };
    });
    pairShapes.set(id, { points, beginDot: shape.beginDot, endDot: shape.endDot });
  }

  const busPoints = new Map<string, Point[]>();
  for (const [id, pts] of state.busPoints) {
    if (pts.length < 2) throw new Error(`Layout bus "${id}" needs at least two points`);
    busPoints.set(
      id,
      pts.map((p, i) => {
        assertFinitePoint(p, `Layout bus "${id}" point[${i}]`);
        return { x: p.x, y: p.y };
      }),
    );
  }

  const contourPoints = new Map<string, Point[]>();
  for (const [id, pts] of state.contourPoints) {
    if (pts.length < 3) throw new Error(`Layout contour "${id}" needs at least three points`);
    contourPoints.set(
      id,
      pts.map((p, i) => {
        assertFinitePoint(p, `Layout contour "${id}" point[${i}]`);
        return { x: p.x, y: p.y };
      }),
    );
  }

  return { nodePositions, pairShapes, busPoints, contourPoints };
}

function applyLayoutState(doc: ScgDocument, state: LayoutState): void {
  for (const [id, pos] of state.nodePositions) {
    const el = doc.elements.get(id);
    if (el?.kind === 'node') el.pos = { x: pos.x, y: pos.y };
  }
  for (const [id, shape] of state.pairShapes) {
    const el = doc.elements.get(id);
    if (el?.kind === 'pair') {
      el.points = shape.points.map((p) => ({ x: p.x, y: p.y }));
      el.beginDot = shape.beginDot;
      el.endDot = shape.endDot;
    }
  }
  for (const [id, pts] of state.busPoints) {
    const el = doc.elements.get(id);
    if (el?.kind === 'bus') el.points = pts.map((p) => ({ x: p.x, y: p.y }));
  }
  for (const [id, pts] of state.contourPoints) {
    const el = doc.elements.get(id);
    if (el?.kind === 'contour') el.points = pts.map((p) => ({ x: p.x, y: p.y }));
  }
}

/** Applies a batch `LayoutState` (e.g. from auto-layout) as a single undoable step. */
export class ApplyLayoutCommand implements ScgCommand {
  readonly label = 'Auto-layout';
  private readonly after: LayoutState;
  private before: LayoutState | undefined;
  private executed = false;

  constructor(after: LayoutState, before?: LayoutState) {
    this.after = validateAndCloneLayoutState(after);
    this.before = before !== undefined ? validateAndCloneLayoutState(before) : undefined;
  }

  execute(doc: ScgDocument): void {
    this.before ??= captureLayoutState(doc);
    applyLayoutState(doc, this.after);
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.before === undefined) {
      throw new Error('ApplyLayoutCommand cannot undo before execute');
    }
    applyLayoutState(doc, this.before);
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    const ids = new Set<string>();
    const addState = (state: LayoutState): void => {
      for (const id of state.nodePositions.keys()) ids.add(id);
      for (const id of state.pairShapes.keys()) ids.add(id);
      for (const id of state.busPoints.keys()) ids.add(id);
      for (const id of state.contourPoints.keys()) ids.add(id);
    };
    addState(this.after);
    if (this.before !== undefined) addState(this.before);
    return ids;
  }
}
