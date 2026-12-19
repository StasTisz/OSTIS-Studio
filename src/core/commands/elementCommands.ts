/*
 * Structural, positional, geometry, and hierarchy editing commands.
 */

import { NO_PARENT, addElement } from '../document.ts';
import { cloneElement, type ScgCommand } from '../history.ts';
import type { Point, ScgDocument, ScgElement } from '../model.ts';
import {
  applyGeometry,
  assertFinitePoint,
  captureGeometry,
  cloneGeometry,
  collectElementRefs,
  computeShiftedGeometry,
  insertElementBefore,
  requireElement,
  type GeometrySnapshot,
} from './shared.ts';

/** Inserts a deep-cloned `ScgElement` into the document and removes it on undo. */
export class AddElementCommand implements ScgCommand {
  readonly label: string;
  private readonly snapshot: ScgElement;
  private executed = false;

  constructor(element: ScgElement, label = `Add ${element.kind}`) {
    this.label = label;
    this.snapshot = cloneElement(element);
  }

  execute(doc: ScgDocument): void {
    addElement(doc, cloneElement(this.snapshot));
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed) {
      throw new Error(`AddElementCommand for "${this.snapshot.id}" cannot undo before execute`);
    }
    if (!doc.elements.delete(this.snapshot.id)) {
      throw new Error(`Element "${this.snapshot.id}" does not exist`);
    }
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    return collectElementRefs(this.snapshot);
  }

  getStructuralElementIds(): Iterable<string> {
    return [this.snapshot.id];
  }
}

/** Removes an element by id and restores its pre-deletion snapshot and exact Map order on undo. */
export class RemoveElementCommand implements ScgCommand {
  readonly label: string;
  private readonly id: string;
  private removed: ScgElement | undefined;
  private nextKey: string | undefined;
  private executed = false;

  constructor(id: string, label = 'Delete element') {
    this.label = label;
    this.id = id;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    let nextKey: string | undefined;
    let found = false;
    for (const key of doc.elements.keys()) {
      if (found) {
        nextKey = key;
        break;
      }
      if (key === this.id) found = true;
    }
    this.removed = cloneElement(element);
    this.nextKey = nextKey;
    doc.elements.delete(this.id);
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.removed === undefined) {
      throw new Error(`RemoveElementCommand for "${this.id}" cannot undo before execute`);
    }
    insertElementBefore(doc, cloneElement(this.removed), this.nextKey);
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    return this.removed !== undefined ? collectElementRefs(this.removed) : [this.id];
  }

  getStructuralElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Translates a single element by `(dx, dy)` in scene pixels; coalesces by `mergeKey` without float drift. */
export class MoveElementCommand implements ScgCommand {
  readonly label = 'Move element';
  readonly id: string;
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;
  private beforeSnapshot: GeometrySnapshot | undefined;
  private afterSnapshot: GeometrySnapshot | undefined;
  private executed = false;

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
    const element = requireElement(doc, this.id);
    if (this.afterSnapshot !== undefined) {
      applyGeometry(element, this.afterSnapshot);
      this.executed = true;
      return;
    }
    const next = computeShiftedGeometry(element, this.dx, this.dy);
    this.beforeSnapshot = captureGeometry(element);
    this.afterSnapshot = next;
    applyGeometry(element, next);
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.beforeSnapshot === undefined) {
      throw new Error(`MoveElementCommand for "${this.id}" cannot undo before execute`);
    }
    applyGeometry(requireElement(doc, this.id), this.beforeSnapshot);
    this.executed = false;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveElementCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const sumDx = this.dx + next.dx;
      const sumDy = this.dy + next.dy;
      if (!Number.isFinite(sumDx) || !Number.isFinite(sumDy)) return null;
      const merged = new MoveElementCommand(this.id, sumDx, sumDy, this.mergeKey);
      if (this.beforeSnapshot !== undefined) merged.beforeSnapshot = cloneGeometry(this.beforeSnapshot);
      if (next.afterSnapshot !== undefined) merged.afterSnapshot = cloneGeometry(next.afterSnapshot);
      merged.executed = this.executed && next.executed;
      return merged;
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Translates a deduplicated set of elements together by `(dx, dy)` in scene pixels without float drift. */
export class MoveElementsCommand implements ScgCommand {
  readonly label = 'Move elements';
  readonly ids: readonly string[];
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;
  private beforeSnapshots: Map<string, GeometrySnapshot> | undefined;
  private afterSnapshots: Map<string, GeometrySnapshot> | undefined;
  private executed = false;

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
    if (this.afterSnapshots !== undefined) {
      for (const el of targets) {
        const snap = this.afterSnapshots.get(el.id);
        if (snap !== undefined) applyGeometry(el, snap);
      }
      this.executed = true;
      return;
    }
    // Validate every shifted target before mutating any element so overflow stays atomic.
    const nextMap = new Map<string, GeometrySnapshot>();
    const prevMap = new Map<string, GeometrySnapshot>();
    for (const el of targets) {
      nextMap.set(el.id, computeShiftedGeometry(el, this.dx, this.dy));
      prevMap.set(el.id, captureGeometry(el));
    }
    this.beforeSnapshots = prevMap;
    this.afterSnapshots = nextMap;
    for (const el of targets) {
      applyGeometry(el, nextMap.get(el.id)!);
    }
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.beforeSnapshots === undefined) {
      throw new Error('MoveElementsCommand cannot undo before execute');
    }
    const targets = this.ids.map((id) => requireElement(doc, id));
    for (const el of targets) {
      const snap = this.beforeSnapshots.get(el.id);
      if (snap !== undefined) applyGeometry(el, snap);
    }
    this.executed = false;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveElementsCommand &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey &&
      next.ids.length === this.ids.length &&
      next.ids.every((id, i) => id === this.ids[i])
    ) {
      const sumDx = this.dx + next.dx;
      const sumDy = this.dy + next.dy;
      if (!Number.isFinite(sumDx) || !Number.isFinite(sumDy)) return null;
      const merged = new MoveElementsCommand(this.ids, sumDx, sumDy, this.mergeKey);
      if (this.beforeSnapshots !== undefined) {
        merged.beforeSnapshots = new Map([...this.beforeSnapshots.entries()].map(([k, v]) => [k, cloneGeometry(v)]));
      }
      if (next.afterSnapshots !== undefined) {
        merged.afterSnapshots = new Map([...next.afterSnapshots.entries()].map(([k, v]) => [k, cloneGeometry(v)]));
      }
      merged.executed = this.executed && next.executed;
      return merged;
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return this.ids;
  }
}

/** Moves one vertex at `pointIndex` on a pair, bus, or contour by `(dx, dy)` scene pixels without float drift. */
export class MoveVertexCommand implements ScgCommand {
  readonly label = 'Move vertex';
  readonly id: string;
  readonly pointIndex: number;
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;
  private beforePoint: Point | undefined;
  private afterPoint: Point | undefined;
  private executed = false;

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

  private requireVertex(doc: ScgDocument): Point {
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no vertices`);
    }
    const point = element.points[this.pointIndex];
    if (point === undefined) {
      throw new Error(`Element "${this.id}" has no point at index ${this.pointIndex}`);
    }
    return point;
  }

  execute(doc: ScgDocument): void {
    const point = this.requireVertex(doc);
    if (this.afterPoint !== undefined) {
      point.x = this.afterPoint.x;
      point.y = this.afterPoint.y;
      this.executed = true;
      return;
    }
    const next = { x: point.x + this.dx, y: point.y + this.dy };
    assertFinitePoint(next, `Moved vertex ${this.pointIndex} of "${this.id}"`);
    this.beforePoint = { x: point.x, y: point.y };
    this.afterPoint = next;
    point.x = next.x;
    point.y = next.y;
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.beforePoint === undefined) {
      throw new Error(`MoveVertexCommand for "${this.id}" cannot undo before execute`);
    }
    const point = this.requireVertex(doc);
    point.x = this.beforePoint.x;
    point.y = this.beforePoint.y;
    this.executed = false;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveVertexCommand &&
      next.id === this.id &&
      next.pointIndex === this.pointIndex &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const sumDx = this.dx + next.dx;
      const sumDy = this.dy + next.dy;
      if (!Number.isFinite(sumDx) || !Number.isFinite(sumDy)) return null;
      const merged = new MoveVertexCommand(this.id, this.pointIndex, sumDx, sumDy, this.mergeKey);
      if (this.beforePoint !== undefined) merged.beforePoint = { ...this.beforePoint };
      if (next.afterPoint !== undefined) merged.afterPoint = { ...next.afterPoint };
      merged.executed = this.executed && next.executed;
      return merged;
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
  readonly mergeKey?: string;
  private prevPoints: Point[] | undefined;
  private executed = false;

  constructor(id: string, newPoints: readonly Point[], mergeKey?: string) {
    this.id = id;
    this.newPoints = newPoints.map((p, i) => {
      assertFinitePoint(p, `SetPointsCommand point[${i}]`);
      return { x: p.x, y: p.y };
    });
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
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prevPoints === undefined) {
      throw new Error(`SetPointsCommand for "${this.id}" cannot undo before execute`);
    }
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no points array`);
    }
    element.points = this.prevPoints.map((p) => ({ x: p.x, y: p.y }));
    this.executed = false;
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
      merged.executed = this.executed && next.executed;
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
  private executed = false;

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
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prevParentId === undefined) {
      throw new Error(`SetParentCommand for "${this.id}" cannot undo before execute`);
    }
    requireElement(doc, this.id).parentId = this.prevParentId;
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    const ids = [this.id];
    if (this.newParentId !== NO_PARENT) ids.push(this.newParentId);
    if (this.prevParentId !== undefined && this.prevParentId !== NO_PARENT) ids.push(this.prevParentId);
    return ids;
  }
}
