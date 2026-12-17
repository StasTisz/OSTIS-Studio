/*
 * Structural, positional, geometry, hierarchy, and batch-layout editing commands.
 */

import { NO_PARENT, addElement } from '../document.ts';
import { cloneElement, type ScgCommand } from '../history.ts';
import type { Point, ScgDocument, ScgElement } from '../model.ts';
import { requireElement, shiftElement } from './shared.ts';

function collectElementRefs(element: ScgElement): string[] {
  const ids = [element.id];
  if (element.parentId !== NO_PARENT) ids.push(element.parentId);
  if (element.kind === 'node' && element.visualAliasOfId !== undefined) {
    ids.push(element.visualAliasOfId);
  } else if (element.kind === 'pair') {
    ids.push(element.beginId, element.endId);
  } else if (element.kind === 'bus') {
    ids.push(element.ownerId);
  }
  return ids;
}

/** Inserts a deep-cloned `ScgElement` into the document and removes it on undo. */
export class AddElementCommand implements ScgCommand {
  readonly label: string;
  private readonly snapshot: ScgElement;

  constructor(element: ScgElement, label = `Add ${element.kind}`) {
    this.label = label;
    this.snapshot = cloneElement(element);
  }

  execute(doc: ScgDocument): void {
    addElement(doc, cloneElement(this.snapshot));
  }

  undo(doc: ScgDocument): void {
    if (!doc.elements.delete(this.snapshot.id)) {
      throw new Error(`Element "${this.snapshot.id}" does not exist`);
    }
  }

  getAffectedElementIds(): Iterable<string> {
    return collectElementRefs(this.snapshot);
  }

  getStructuralElementIds(): Iterable<string> {
    return [this.snapshot.id];
  }
}

/** Removes an element by id and restores its pre-deletion snapshot on undo. */
export class RemoveElementCommand implements ScgCommand {
  readonly label: string;
  private readonly id: string;
  private removed: ScgElement | undefined;

  constructor(id: string, label = 'Delete element') {
    this.label = label;
    this.id = id;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    this.removed = cloneElement(element);
    doc.elements.delete(this.id);
  }

  undo(doc: ScgDocument): void {
    if (this.removed === undefined) {
      throw new Error(`RemoveElementCommand for "${this.id}" cannot undo before execute`);
    }
    addElement(doc, cloneElement(this.removed));
  }

  getAffectedElementIds(): Iterable<string> {
    return this.removed !== undefined ? collectElementRefs(this.removed) : [this.id];
  }

  getStructuralElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Translates a single element by `(dx, dy)` in scene pixels; coalesces by `mergeKey`. */
export class MoveElementCommand implements ScgCommand {
  readonly label = 'Move element';
  readonly id: string;
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;

  constructor(id: string, dx: number, dy: number, mergeKey?: string) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`Move delta must be finite, got (${dx}, ${dy})`);
    }
    this.id = id;
    this.dx = dx;
    this.dy = dy;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    shiftElement(requireElement(doc, this.id), this.dx, this.dy);
  }

  undo(doc: ScgDocument): void {
    shiftElement(requireElement(doc, this.id), -this.dx, -this.dy);
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveElementCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      return new MoveElementCommand(this.id, this.dx + next.dx, this.dy + next.dy, this.mergeKey);
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Translates a deduplicated set of elements together by `(dx, dy)` in scene pixels. */
export class MoveElementsCommand implements ScgCommand {
  readonly label = 'Move elements';
  readonly ids: readonly string[];
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;

  constructor(ids: readonly string[], dx: number, dy: number, mergeKey?: string) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`Move delta must be finite, got (${dx}, ${dy})`);
    }
    this.ids = [...new Set(ids)];
    this.dx = dx;
    this.dy = dy;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const targets = this.ids.map((id) => requireElement(doc, id));
    for (const el of targets) shiftElement(el, this.dx, this.dy);
  }

  undo(doc: ScgDocument): void {
    const targets = this.ids.map((id) => requireElement(doc, id));
    for (const el of targets) shiftElement(el, -this.dx, -this.dy);
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveElementsCommand &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey &&
      next.ids.length === this.ids.length &&
      next.ids.every((id, i) => id === this.ids[i])
    ) {
      return new MoveElementsCommand(this.ids, this.dx + next.dx, this.dy + next.dy, this.mergeKey);
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return this.ids;
  }
}

/** Moves one vertex at `pointIndex` on a pair, bus, or contour by `(dx, dy)` scene pixels. */
export class MoveVertexCommand implements ScgCommand {
  readonly label = 'Move vertex';
  readonly id: string;
  readonly pointIndex: number;
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;

  constructor(id: string, pointIndex: number, dx: number, dy: number, mergeKey?: string) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`Move delta must be finite, got (${dx}, ${dy})`);
    }
    this.id = id;
    this.pointIndex = pointIndex;
    this.dx = dx;
    this.dy = dy;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  private shiftVertex(doc: ScgDocument, dx: number, dy: number): void {
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no vertices`);
    }
    const point = element.points[this.pointIndex];
    if (point === undefined) {
      throw new Error(`Element "${this.id}" has no point at index ${this.pointIndex}`);
    }
    point.x += dx;
    point.y += dy;
  }

  execute(doc: ScgDocument): void {
    this.shiftVertex(doc, this.dx, this.dy);
  }

  undo(doc: ScgDocument): void {
    this.shiftVertex(doc, -this.dx, -this.dy);
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveVertexCommand &&
      next.id === this.id &&
      next.pointIndex === this.pointIndex &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      return new MoveVertexCommand(this.id, this.pointIndex, this.dx + next.dx, this.dy + next.dy, this.mergeKey);
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Replaces the polyline/polygon vertices of a pair, bus (`>= 2`), or contour (`>= 3`). */
export class SetPointsCommand implements ScgCommand {
  readonly label = 'Edit shape points';
  private readonly id: string;
  private readonly newPoints: Point[];
  private readonly mergeKey?: string;
  private prevPoints: Point[] | undefined;

  constructor(id: string, newPoints: readonly Point[], mergeKey?: string) {
    this.id = id;
    this.newPoints = newPoints.map((p) => ({ x: p.x, y: p.y }));
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no points array`);
    }
    if (element.kind === 'bus' && this.newPoints.length < 2) {
      throw new Error(`Bus "${this.id}" needs at least two points`);
    }
    if (element.kind === 'contour' && this.newPoints.length < 3) {
      throw new Error(`Contour "${this.id}" needs at least three points`);
    }
    if (this.prevPoints === undefined) {
      this.prevPoints = element.points.map((p) => ({ x: p.x, y: p.y }));
    }
    element.points = this.newPoints.map((p) => ({ x: p.x, y: p.y }));
  }

  undo(doc: ScgDocument): void {
    if (this.prevPoints === undefined) {
      throw new Error(`SetPointsCommand for "${this.id}" cannot undo before execute`);
    }
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no points array`);
    }
    element.points = this.prevPoints.map((p) => ({ x: p.x, y: p.y }));
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetPointsCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const merged = new SetPointsCommand(this.id, next.newPoints, this.mergeKey);
      if (this.prevPoints !== undefined) {
        merged.prevPoints = this.prevPoints.map((p) => ({ x: p.x, y: p.y }));
      }
      return merged;
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Reparents an element to a contour (or `NO_PARENT`), rejecting contour parent cycles. */
export class SetParentCommand implements ScgCommand {
  readonly label = 'Move to contour';
  private readonly id: string;
  private readonly newParentId: string;
  private prevParentId: string | undefined;

  constructor(id: string, newParentId: string) {
    this.id = id;
    this.newParentId = newParentId;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    if (this.newParentId !== NO_PARENT) {
      const target = doc.elements.get(this.newParentId);
      if (target === undefined) throw new Error(`Target parent "${this.newParentId}" does not exist`);
      if (target.kind !== 'contour') {
        throw new Error(`Target parent "${this.newParentId}" is a ${target.kind}, not a contour`);
      }
    }
    if (element.kind === 'contour' && this.newParentId !== NO_PARENT) {
      let current = this.newParentId;
      const visited = new Set<string>();
      while (current !== NO_PARENT && !visited.has(current)) {
        if (current === this.id) {
          throw new Error(`Moving contour "${this.id}" into "${this.newParentId}" would create a parent cycle`);
        }
        visited.add(current);
        const parent = doc.elements.get(current);
        if (parent?.kind !== 'contour') break;
        current = parent.parentId;
      }
    }
    this.prevParentId = element.parentId;
    element.parentId = this.newParentId;
  }

  undo(doc: ScgDocument): void {
    if (this.prevParentId === undefined) {
      throw new Error(`SetParentCommand for "${this.id}" cannot undo before execute`);
    }
    requireElement(doc, this.id).parentId = this.prevParentId;
  }

  getAffectedElementIds(): Iterable<string> {
    const ids = [this.id];
    if (this.newParentId !== NO_PARENT) ids.push(this.newParentId);
    if (this.prevParentId !== undefined && this.prevParentId !== NO_PARENT) ids.push(this.prevParentId);
    return ids;
  }
}

/* ----------------------------------------------------- layout command */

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

  constructor(after: LayoutState, before?: LayoutState) {
    this.after = after;
    this.before = before;
  }

  execute(doc: ScgDocument): void {
    this.before ??= captureLayoutState(doc);
    applyLayoutState(doc, this.after);
  }

  undo(doc: ScgDocument): void {
    if (this.before === undefined) {
      throw new Error('ApplyLayoutCommand cannot undo before execute');
    }
    applyLayoutState(doc, this.before);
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
