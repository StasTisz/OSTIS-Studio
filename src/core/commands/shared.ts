/*
 * Shared element lookup & shift guards for editing commands.
 */

import type { ScgDocument, ScgElement, ScgNode, ScgPair } from '../model.ts';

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

/** Translates a node position or all polyline/polygon points of `element` in-place by `(dx, dy)`. */
export function shiftElement(element: ScgElement, dx: number, dy: number): void {
  if (element.kind === 'node') {
    element.pos.x += dx;
    element.pos.y += dy;
    return;
  }
  for (const point of element.points) {
    point.x += dx;
    point.y += dy;
  }
}
