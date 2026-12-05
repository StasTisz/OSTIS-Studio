/*
 * Shelf packing: connected components flow into rows of roughly 16:10 width, and a scope
 * contour shrinks tightly around everything placed inside it.
 */

import { NO_PARENT } from '../../core/document.ts';
import { getDisplayIdtf } from '../../core/model.ts';
import type { LayoutContext } from './types.ts';
import { nodeExtent, translateSubtree } from './context.ts';
import type { LaidOutComponent } from './types.ts';

const MIN_ROW_WIDTH = 1150;
const ROW_ASPECT = 1.65;
const PAIR_BEND_MARGIN = 16;
const DEFAULT_CONTOUR_BOX = { width: 160, height: 100 };

/** Packs laid-out components into rows (~16:10 aspect), translating each into its shelf. */
export function packComponents(ctx: LayoutContext, laidComponents: readonly LaidOutComponent[]): void {
  const componentGap = ctx.options.componentGap;

  let totalArea = 0;
  for (const c of laidComponents) {
    totalArea += (c.bbox.maxX - c.bbox.minX + componentGap) * (c.bbox.maxY - c.bbox.minY + componentGap);
  }
  const targetRowWidth = Math.max(MIN_ROW_WIDTH, Math.sqrt(totalArea * ROW_ASPECT));

  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  for (const c of laidComponents) {
    const w = c.bbox.maxX - c.bbox.minX;
    const h = c.bbox.maxY - c.bbox.minY;
    if (cursorX > 0 && cursorX + w > targetRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + componentGap;
      rowHeight = 0;
    }
    const dx = cursorX - c.bbox.minX;
    const dy = cursorY - c.bbox.minY;
    const moved = new Set<string>();
    for (const id of c.itemIds) translateSubtree(ctx, id, dx, dy, moved);
    for (const id of c.allNodeIds) {
      if (!moved.has(id)) translateSubtree(ctx, id, dx, dy, moved);
    }
    for (const pid of c.pairIds) {
      if (!moved.has(pid)) translateSubtree(ctx, pid, dx, dy, moved);
    }
    cursorX += w + componentGap;
    if (h > rowHeight) rowHeight = h;
  }
}

/**
 * Sizes the scope contour's polygon tightly around all placed direct items, satellites and
 * pairs, and moves the content so the contour starts at (0, 0) in local coordinates.
 */
export function fitContourBox(ctx: LayoutContext, scopeId: string, directItemIds: ReadonlySet<string>): void {
  if (scopeId === NO_PARENT) return;
  const contour = ctx.doc.elements.get(scopeId);
  if (contour?.kind !== 'contour') return;

  const allItemIds = [...directItemIds];
  const scopePairIds: string[] = [];
  for (const el of ctx.doc.elements.values()) {
    if (el.kind === 'pair' && (ctx.effectiveParent.get(el.id) ?? NO_PARENT) === scopeId) {
      scopePairIds.push(el.id);
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const id of allItemIds) {
    const el = ctx.doc.elements.get(id);
    if (el?.kind === 'node') {
      const p = ctx.positions.nodePositions.get(id) ?? el.pos;
      const ext = nodeExtent(el);
      minX = Math.min(minX, p.x - ext.left);
      maxX = Math.max(maxX, p.x + ext.right);
      minY = Math.min(minY, p.y - ext.top);
      maxY = Math.max(maxY, p.y + ext.bottom);
    } else if (el?.kind === 'contour') {
      const box = ctx.contourBoxes.get(id);
      if (box !== undefined) {
        minX = Math.min(minX, box.minX);
        maxX = Math.max(maxX, box.maxX);
        minY = Math.min(minY, box.minY);
        maxY = Math.max(maxY, box.maxY);
      }
    }
  }
  for (const pid of scopePairIds) {
    const shape = ctx.positions.pairShapes.get(pid);
    if (shape === undefined) continue;
    for (const pt of shape.points) {
      minX = Math.min(minX, pt.x - PAIR_BEND_MARGIN);
      maxX = Math.max(maxX, pt.x + PAIR_BEND_MARGIN);
      minY = Math.min(minY, pt.y - PAIR_BEND_MARGIN);
      maxY = Math.max(maxY, pt.y + PAIR_BEND_MARGIN);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = DEFAULT_CONTOUR_BOX.width;
    maxY = DEFAULT_CONTOUR_BOX.height;
  } else {
    // Extra headroom for the contour's own identifier label.
    const topPad = getDisplayIdtf(contour).length > 0 ? ctx.options.contourPadding + 16 : ctx.options.contourPadding;
    minX -= ctx.options.contourPadding;
    maxX += ctx.options.contourPadding;
    minY -= topPad;
    maxY += ctx.options.contourPadding;
  }

  const shiftX = -minX;
  const shiftY = -minY;
  const moved = new Set<string>();
  for (const id of allItemIds) translateSubtree(ctx, id, shiftX, shiftY, moved);
  for (const pid of scopePairIds) translateSubtree(ctx, pid, shiftX, shiftY, moved);

  const normMaxX = maxX - minX;
  const normMaxY = maxY - minY;
  ctx.contourBoxes.set(scopeId, { minX: 0, minY: 0, maxX: normMaxX, maxY: normMaxY });
  ctx.positions.contourPoints.set(scopeId, [
    { x: 0, y: 0 },
    { x: normMaxX, y: 0 },
    { x: normMaxX, y: normMaxY },
    { x: 0, y: normMaxY },
  ]);
}
