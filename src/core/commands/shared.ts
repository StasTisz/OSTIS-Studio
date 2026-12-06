/*
 * Shared element lookup & shift guards for editing commands.
 */

import type { ScgDocument, ScgElement, ScgNode, ScgPair } from '../model.ts';

export function requireElement(doc: ScgDocument, id: string): ScgElement {
  const element = doc.elements.get(id);
  if (element === undefined) throw new Error(`Element "${id}" does not exist`);
  return element;
}

export function requireNode(doc: ScgDocument, id: string): ScgNode {
  const element = requireElement(doc, id);
  if (element.kind !== 'node') throw new Error(`Element "${id}" is a ${element.kind}, not a node`);
  return element;
}

export function requirePair(doc: ScgDocument, id: string): ScgPair {
  const element = requireElement(doc, id);
  if (element.kind !== 'pair') throw new Error(`Element "${id}" is a ${element.kind}, not a pair`);
  return element;
}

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
