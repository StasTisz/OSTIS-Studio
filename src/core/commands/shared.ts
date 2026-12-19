/*
 * Shared element lookup, validation, and bit-exact geometry snapshot helpers for editing commands.
 */

import { NO_PARENT, type Point, type ScgDocument, type ScgElement, type ScgNode, type ScgPair } from '../model.ts';

/** Collects an element's id and all direct structural references it holds (for conflict tracking). */
export function collectElementRefs(element: ScgElement): string[] {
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

/** Inserts `element` immediately before `beforeKey` in `doc.elements` (or at the end if absent). */
export function insertElementBefore(doc: ScgDocument, element: ScgElement, beforeKey: string | undefined): void {
  if (element.id === NO_PARENT) throw new Error(`Element id "${NO_PARENT}" is reserved`);
  if (doc.elements.has(element.id)) throw new Error(`Duplicate element id "${element.id}"`);
  if (beforeKey === undefined || !doc.elements.has(beforeKey)) {
    doc.elements.set(element.id, element);
    return;
  }
  const entries = [...doc.elements.entries()];
  doc.elements.clear();
  for (const [k, v] of entries) {
    if (k === beforeKey) doc.elements.set(element.id, element);
    doc.elements.set(k, v);
  }
}

/** Returns the element for `id` or throws when absent from `doc`. */
export function requireElement(doc: ScgDocument, id: string): ScgElement {
  const element = doc.elements.get(id);
  if (element === undefined) throw new Error(`Element "${id}" does not exist`);
  return element;
}

/** Returns the `ScgNode` for `id` or throws when missing or of another element kind. */
export function requireNode(doc: ScgDocument, id: string): ScgNode {
  const element = requireElement(doc, id);
  if (element.kind !== 'node') throw new Error(`Element "${id}" is a ${element.kind}, not a node`);
  return element;
}

/** Returns the `ScgPair` for `id` or throws when missing or of another element kind. */
export function requirePair(doc: ScgDocument, id: string): ScgPair {
  const element = requireElement(doc, id);
  if (element.kind !== 'pair') throw new Error(`Element "${id}" is a ${element.kind}, not a pair`);
  return element;
}

/** Throws if either coordinate of `point` is `NaN` or `±Infinity`. */
export function assertFinitePoint(point: Point, label: string): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error(`${label} must have finite coordinates, got (${point.x}, ${point.y})`);
  }
}

/** Throws if a pair attachment `dot` offset is non-finite or negative. */
export function assertValidDot(dot: number, label: string): void {
  if (!Number.isFinite(dot) || dot < 0) {
    throw new Error(`${label} must be a finite number >= 0, got ${dot}`);
  }
}

/** Bit-exact snapshot of an element's position or vertex array for drift-free undo/redo. */
export type GeometrySnapshot =
  { readonly kind: 'node'; readonly pos: Point } | { readonly kind: 'points'; readonly points: Point[] };

/** Captures a deep snapshot of an element's current geometry. */
export function captureGeometry(element: ScgElement): GeometrySnapshot {
  if (element.kind === 'node') {
    return { kind: 'node', pos: { x: element.pos.x, y: element.pos.y } };
  }
  return { kind: 'points', points: element.points.map((p) => ({ x: p.x, y: p.y })) };
}

/** Clones a previously captured `GeometrySnapshot` so merged commands never share mutable points. */
export function cloneGeometry(snapshot: GeometrySnapshot): GeometrySnapshot {
  if (snapshot.kind === 'node') {
    return { kind: 'node', pos: { x: snapshot.pos.x, y: snapshot.pos.y } };
  }
  return { kind: 'points', points: snapshot.points.map((p) => ({ x: p.x, y: p.y })) };
}

/** Computes a translated `GeometrySnapshot` without mutating `element`, throwing if any coordinate overflows. */
export function computeShiftedGeometry(element: ScgElement, dx: number, dy: number): GeometrySnapshot {
  if (element.kind === 'node') {
    const pos = { x: element.pos.x + dx, y: element.pos.y + dy };
    assertFinitePoint(pos, `Moved node "${element.id}"`);
    return { kind: 'node', pos };
  }
  const points = element.points.map((p, i) => {
    const next = { x: p.x + dx, y: p.y + dy };
    assertFinitePoint(next, `Moved ${element.kind} "${element.id}" point[${i}]`);
    return next;
  });
  return { kind: 'points', points };
}

/** Applies a captured `GeometrySnapshot` onto `element` using fresh point copies. */
export function applyGeometry(element: ScgElement, snapshot: GeometrySnapshot): void {
  if (element.kind === 'node') {
    if (snapshot.kind !== 'node') {
      throw new Error(`Geometry snapshot mismatch for node "${element.id}"`);
    }
    element.pos = { x: snapshot.pos.x, y: snapshot.pos.y };
    return;
  }
  if (snapshot.kind !== 'points') {
    throw new Error(`Geometry snapshot mismatch for ${element.kind} "${element.id}"`);
  }
  element.points = snapshot.points.map((p) => ({ x: p.x, y: p.y }));
}
