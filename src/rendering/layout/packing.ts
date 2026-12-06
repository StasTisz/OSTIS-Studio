/*
 * Balanced 2D shelf packing for components and contours:
 * - Multi-element components and contours pack via height-sorted best-fit 2D shelves (~1.55:1 aspect).
 * - Isolated single-node declarations pack into a compact multi-column strip below structural blocks.
 * - `fitContourBox` wraps nodes, child contours, pair bends, AND routed `ScgBus` trunks tightly.
 */

import { NO_PARENT } from '../../core/document.ts';
import { nodeExtent, translateSubtree } from './context.ts';
import type { LaidOutComponent, LayoutContext } from './types.ts';

const MIN_ROW_WIDTH = 1150;
const ROW_ASPECT = 1.55;
const PAIR_BEND_MARGIN = 16;
const BUS_BEND_MARGIN = 10;
const DEFAULT_CONTOUR_BOX = { width: 160, height: 100 };

interface Shelf {
  y: number;
  height: number;
  usedX: number;
}

function translateComponent(ctx: LayoutContext, c: LaidOutComponent, dx: number, dy: number): void {
  const moved = new Set<string>();
  for (const id of c.itemIds) translateSubtree(ctx, id, dx, dy, moved);
  for (const id of c.allNodeIds) {
    if (!moved.has(id)) translateSubtree(ctx, id, dx, dy, moved);
  }
  for (const pid of c.pairIds) {
    if (!moved.has(pid)) translateSubtree(ctx, pid, dx, dy, moved);
  }
  for (const bid of c.busIds) {
    if (!moved.has(bid)) translateSubtree(ctx, bid, dx, dy, moved);
  }
}

function isIsolatedSingleNode(ctx: LayoutContext, c: LaidOutComponent): boolean {
  if (c.itemIds.length !== 1 || c.pairIds.length !== 0 || c.busIds.length !== 0) return false;
  return ctx.doc.elements.get(c.itemIds[0]!)?.kind === 'node';
}

interface StructuralItem {
  readonly comp: LaidOutComponent;
  readonly w: number;
  readonly h: number;
  readonly idx: number;
}

interface ShelfResult {
  readonly placements: { readonly comp: LaidOutComponent; readonly x: number; readonly y: number }[];
  readonly maxX: number;
  readonly maxY: number;
  readonly aspectPenalty: number;
}

function simulateShelves(items: readonly StructuralItem[], targetRowWidth: number, componentGap: number): ShelfResult {
  const shelves: Shelf[] = [];
  const placements: { readonly comp: LaidOutComponent; readonly x: number; readonly y: number }[] = [];
  let usedMaxX = 0;
  let usedMaxY = 0;

  for (const item of items) {
    let chosen: Shelf | undefined;
    let bestSlack = Infinity;
    for (const shelf of shelves) {
      const nextX = shelf.usedX === 0 ? item.w : shelf.usedX + componentGap + item.w;
      if (nextX <= targetRowWidth && item.h <= shelf.height) {
        const slack = shelf.height - item.h;
        if (slack < bestSlack) {
          bestSlack = slack;
          chosen = shelf;
        }
      }
    }

    if (chosen === undefined) {
      const y = shelves.length === 0 ? 0 : usedMaxY + componentGap;
      chosen = { y, height: item.h, usedX: 0 };
      shelves.push(chosen);
    }

    const placeX = chosen.usedX === 0 ? 0 : chosen.usedX + componentGap;
    const placeY = chosen.y;
    placements.push({ comp: item.comp, x: placeX, y: placeY });
    chosen.usedX = placeX + item.w;
    if (chosen.usedX > usedMaxX) usedMaxX = chosen.usedX;
    if (placeY + item.h > usedMaxY) usedMaxY = placeY + item.h;
  }

  const ratio = usedMaxX > 0 && usedMaxY > 0 ? Math.max(usedMaxX / usedMaxY, usedMaxY / usedMaxX) : 1;
  return { placements, maxX: usedMaxX, maxY: usedMaxY, aspectPenalty: ratio };
}

/** Packs laid-out components into balanced 2D shelves plus a tidy isolated-node strip. */
export function packComponents(ctx: LayoutContext, laidComponents: readonly LaidOutComponent[]): void {
  if (laidComponents.length === 0) return;
  const componentGap = ctx.options.componentGap;

  const structural: StructuralItem[] = [];
  const isolated: StructuralItem[] = [];

  for (let idx = 0; idx < laidComponents.length; idx++) {
    const comp = laidComponents[idx]!;
    const w = comp.bbox.maxX - comp.bbox.minX;
    const h = comp.bbox.maxY - comp.bbox.minY;
    if (isIsolatedSingleNode(ctx, comp)) {
      isolated.push({ comp, w, h, idx });
    } else {
      structural.push({ comp, w, h, idx });
    }
  }

  let usedMaxX = 0;
  let usedMaxY = 0;

  if (structural.length > 0) {
    let totalArea = 0;
    let maxW = 0;
    for (const s of structural) {
      totalArea += (s.w + componentGap) * (s.h + componentGap);
      if (s.w > maxW) maxW = s.w;
    }
    structural.sort((a, b) => (b.h !== a.h ? b.h - a.h : b.w !== a.w ? b.w - a.w : a.idx - b.idx));

    const candidates = [
      Math.max(MIN_ROW_WIDTH, maxW, Math.sqrt(totalArea * ROW_ASPECT)),
      Math.max(MIN_ROW_WIDTH, maxW, Math.sqrt(totalArea * 1.9)),
    ];
    if (structural.length >= 2) {
      const sortedWidths = [...structural].sort((a, b) => a.w - b.w);
      const twoSmallest = sortedWidths[0]!.w + sortedWidths[1]!.w + componentGap;
      candidates.push(Math.max(MIN_ROW_WIDTH, maxW, twoSmallest));
    }

    let bestResult = simulateShelves(structural, candidates[0]!, componentGap);
    for (let i = 1; i < candidates.length; i++) {
      const next = simulateShelves(structural, candidates[i]!, componentGap);
      if (next.aspectPenalty < bestResult.aspectPenalty - 0.05) {
        bestResult = next;
      }
    }

    for (const pl of bestResult.placements) {
      translateComponent(ctx, pl.comp, pl.x - pl.comp.bbox.minX, pl.y - pl.comp.bbox.minY);
    }
    usedMaxX = bestResult.maxX;
    usedMaxY = bestResult.maxY;
  }

  if (isolated.length > 0) {
    const isoGapX = Math.min(componentGap, 32);
    const isoGapY = Math.min(componentGap, 24);
    let isoArea = 0;
    for (const item of isolated) isoArea += (item.w + isoGapX) * (item.h + isoGapY);
    const targetStripWidth =
      structural.length > 0 ? Math.max(MIN_ROW_WIDTH, usedMaxX) : Math.max(600, Math.sqrt(isoArea * ROW_ASPECT));

    let cursorX = 0;
    let cursorY = structural.length > 0 ? usedMaxY + componentGap : 0;
    let rowHeight = 0;

    for (const item of isolated) {
      if (cursorX > 0 && cursorX + item.w > targetStripWidth) {
        cursorX = 0;
        cursorY += rowHeight + isoGapY;
        rowHeight = 0;
      }
      translateComponent(ctx, item.comp, cursorX - item.comp.bbox.minX, cursorY - item.comp.bbox.minY);
      cursorX += item.w + isoGapX;
      if (item.h > rowHeight) rowHeight = item.h;
    }
  }
}

/**
 * Sizes the scope contour's polygon tightly around all placed direct items, satellites,
 * pairs, and routed buses, and moves the content so the contour starts at (0, 0) locally.
 */
export function fitContourBox(ctx: LayoutContext, scopeId: string, directItemIds: ReadonlySet<string>): void {
  if (scopeId === NO_PARENT) return;
  const contour = ctx.doc.elements.get(scopeId);
  if (contour?.kind !== 'contour') return;

  const allItemIds = [...directItemIds];
  const scopePairIds: string[] = [];
  const scopeBusIds: string[] = [];
  for (const el of ctx.doc.elements.values()) {
    if ((ctx.effectiveParent.get(el.id) ?? NO_PARENT) !== scopeId) continue;
    if (el.kind === 'pair') scopePairIds.push(el.id);
    else if (el.kind === 'bus') scopeBusIds.push(el.id);
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const id of allItemIds) {
    const el = ctx.doc.elements.get(id);
    if (el?.kind === 'node') {
      const p = ctx.positions.nodePositions.get(id) ?? el.pos;
      const ext = nodeExtent(el, ctx.resolveLabel);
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
  for (const bid of scopeBusIds) {
    const pts = ctx.positions.busPoints.get(bid);
    if (pts === undefined) continue;
    for (const pt of pts) {
      minX = Math.min(minX, pt.x - BUS_BEND_MARGIN);
      maxX = Math.max(maxX, pt.x + BUS_BEND_MARGIN);
      minY = Math.min(minY, pt.y - BUS_BEND_MARGIN);
      maxY = Math.max(maxY, pt.y + BUS_BEND_MARGIN);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = DEFAULT_CONTOUR_BOX.width;
    maxY = DEFAULT_CONTOUR_BOX.height;
  } else {
    // Extra headroom for the contour's own identifier label.
    const topPad = ctx.resolveLabel(contour).length > 0 ? ctx.options.contourPadding + 16 : ctx.options.contourPadding;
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
  for (const bid of scopeBusIds) translateSubtree(ctx, bid, shiftX, shiftY, moved);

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
