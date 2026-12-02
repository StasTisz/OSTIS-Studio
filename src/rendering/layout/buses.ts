/*
 * Bus preservation: auto-layout does not route buses, it moves an existing bus by the delta
 * of its owner node and re-anchors the first point on the node.
 */

import type { LayoutContext } from './types.ts';

export function shiftBuses(ctx: LayoutContext): void {
  for (const el of ctx.doc.elements.values()) {
    if (el.kind !== 'bus') continue;
    const oldPos = ctx.origNodePos.get(el.ownerId);
    const newPos = ctx.positions.nodePositions.get(el.ownerId);
    if (oldPos !== undefined && newPos !== undefined && el.points.length >= 2) {
      const dx = newPos.x - oldPos.x;
      const dy = newPos.y - oldPos.y;
      const shifted = el.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
      shifted[0] = { x: newPos.x, y: newPos.y };
      ctx.positions.busPoints.set(el.id, shifted);
    }
  }
}
