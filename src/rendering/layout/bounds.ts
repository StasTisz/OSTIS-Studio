/*
 * Bounding boxes and collision relief: the tight local box of a laid-out component, and the pass
 * that pushes stacked edge-attribute labels apart so they never overlap each other or nodes.
 */

import type { Point, ScgDocument, ScgElement, ScgNode } from '../../core/model.ts';
import type { Box, ExtentBox, PairShape } from './types.ts';

export function resolveSatelliteOverlaps(
  satellites: readonly ScgNode[],
  primaryIds: readonly string[],
  nodePositions: Map<string, Point>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
): void {
  interface BoxRect {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }
  const fixedBoxes: BoxRect[] = [];
  for (const id of primaryIds) {
    const cb = contourBoxes.get(id);
    if (cb !== undefined) {
      fixedBoxes.push({ ...cb });
    } else {
      const p = nodePositions.get(id);
      if (p !== undefined) {
        fixedBoxes.push({ minX: p.x - 18, maxX: p.x + 120, minY: p.y - 24, maxY: p.y + 18 });
      }
    }
  }

  const placed: BoxRect[] = [...fixedBoxes];
  for (const sat of satellites) {
    const ext = nodeExtent(sat);
    let pos = nodePositions.get(sat.id) ?? { x: 0, y: 0 };
    for (let attempt = 0; attempt < 6; attempt++) {
      const box: BoxRect = {
        minX: pos.x - ext.left,
        maxX: pos.x + ext.right,
        minY: pos.y - ext.top,
        maxY: pos.y + ext.bottom,
      };
      const hit = placed.find(
        (b) => !(box.maxX + 6 < b.minX || box.minX - 6 > b.maxX || box.maxY + 4 < b.minY || box.minY - 4 > b.maxY),
      );
      if (hit === undefined) {
        placed.push(box);
        break;
      }
      pos = { x: pos.x, y: hit.minY - ext.bottom - 8 };
      nodePositions.set(sat.id, pos);
    }
  }
}

export function computeGroupBounds(
  primaryIds: readonly string[],
  nodeIds: readonly string[],
  pairIds: readonly string[],
  doc: ScgDocument,
  nodePositions: ReadonlyMap<string, Point>,
  pairShapes: ReadonlyMap<string, PairShape>,
  contourBoxes: ReadonlyMap<string, Box>,
  nodeExtent: (node: ScgNode) => ExtentBox,
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const id of primaryIds) {
    const cb = contourBoxes.get(id);
    if (cb !== undefined) {
      minX = Math.min(minX, cb.minX);
      minY = Math.min(minY, cb.minY);
      maxX = Math.max(maxX, cb.maxX);
      maxY = Math.max(maxY, cb.maxY);
    }
  }
  for (const id of nodeIds) {
    const el: ScgElement | undefined = doc.elements.get(id);
    if (el?.kind !== 'node') continue;
    const p = nodePositions.get(id) ?? el.pos;
    const ext = nodeExtent(el);
    minX = Math.min(minX, p.x - ext.left);
    maxX = Math.max(maxX, p.x + ext.right);
    minY = Math.min(minY, p.y - ext.top);
    maxY = Math.max(maxY, p.y + ext.bottom);
  }
  for (const pid of pairIds) {
    const shape = pairShapes.get(pid);
    if (shape === undefined) continue;
    for (const pt of shape.points) {
      minX = Math.min(minX, pt.x - 16);
      maxX = Math.max(maxX, pt.x + 16);
      minY = Math.min(minY, pt.y - 16);
      maxY = Math.max(maxY, pt.y + 16);
    }
  }

  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 60, maxY: 40 };
  return { minX, minY, maxX, maxY };
}
