/*
 * SCg bus auto-routing: sizes each hub's vertical bus trunk to span its connected endpoints,
 * spreads pair attachment points (`beginDot`/`endDot`) evenly along the trunk with minimum
 * spacing so arcs exit cleanly in parallel, and preserves unrouted buses by owner delta.
 */

import type { Point, ScgBus, ScgPair } from '../../core/model.ts';
import { nodeExtent } from './context.ts';
import type { LayoutContext, PrimaryEdge } from './types.ts';

const BUS_MIN_LENGTH = 56;
const BUS_TAIL_PADDING = 14;
const BUS_OWNER_CLEARANCE = 22;
const BUS_MIN_PORT_STEP = 16;

/** Computed bus attachment dot offsets and coordinates for one pair endpoint. */
export interface BusAttachment {
  readonly beginDot?: number;
  readonly beginPoint?: Point;
  readonly endDot?: number;
  readonly endPoint?: Point;
}

/** Auto-routed bus IDs and per-pair attachment points for a single laid-out component. */
export interface RoutedComponentBuses {
  readonly busIds: string[];
  readonly attachments: Map<string, BusAttachment>;
}

function anchorOf(ctx: LayoutContext, id: string): Point | undefined {
  const np = ctx.positions.nodePositions.get(id);
  if (np !== undefined) return np;
  const cb = ctx.contourBoxes.get(id);
  if (cb !== undefined) return { x: (cb.minX + cb.maxX) / 2, y: (cb.minY + cb.maxY) / 2 };
  return undefined;
}

/**
 * Auto-routes every `ScgBus` owned by a node in `comp` and returns per-pair bus attachment
 * coordinates and `beginDot`/`endDot` values.
 */
export function routeComponentBuses(
  ctx: LayoutContext,
  comp: readonly string[],
  compEdges: readonly PrimaryEdge[],
): RoutedComponentBuses {
  const compSet = new Set(comp);
  const busIds: string[] = [];
  const attachments = new Map<string, BusAttachment>();

  const buses: ScgBus[] = [];
  for (const el of ctx.doc.elements.values()) {
    if (el.kind === 'bus' && compSet.has(el.ownerId)) {
      buses.push(el);
      busIds.push(el.id);
    }
  }
  if (buses.length === 0) return { busIds, attachments };

  const compPairIds = new Set(compEdges.map((e) => e.pairId));
  const pairsByBus = new Map<string, { pair: ScgPair; side: 'begin' | 'end'; target: Point }[]>();
  for (const bus of buses) pairsByBus.set(bus.id, []);

  for (const el of ctx.doc.elements.values()) {
    if (el.kind !== 'pair' || !compPairIds.has(el.id)) continue;
    if (pairsByBus.has(el.beginId)) {
      const target = anchorOf(ctx, ctx.busOwner.get(el.endId) ?? el.endId);
      if (target !== undefined) pairsByBus.get(el.beginId)!.push({ pair: el, side: 'begin', target });
    }
    if (pairsByBus.has(el.endId)) {
      const target = anchorOf(ctx, ctx.busOwner.get(el.beginId) ?? el.beginId);
      if (target !== undefined) pairsByBus.get(el.endId)!.push({ pair: el, side: 'end', target });
    }
  }

  for (const bus of buses) {
    const ownerPos = ctx.positions.nodePositions.get(bus.ownerId);
    if (ownerPos === undefined) continue;

    const entries = pairsByBus.get(bus.id) ?? [];
    if (entries.length === 0) {
      ctx.positions.busPoints.set(bus.id, [
        { x: ownerPos.x, y: ownerPos.y },
        { x: ownerPos.x, y: ownerPos.y + BUS_MIN_LENGTH },
      ]);
      continue;
    }

    entries.sort((a, b) =>
      a.target.y !== b.target.y
        ? a.target.y - b.target.y
        : a.target.x !== b.target.x
          ? a.target.x - b.target.x
          : a.pair.id < b.pair.id
            ? -1
            : 1,
    );

    const minTargetY = entries[0]!.target.y;
    const maxTargetY = entries[entries.length - 1]!.target.y;

    // Never drive a vertical bus bar through another node sitting above/below the owner in the same column.
    let minAllowedY = -Infinity;
    let maxAllowedY = Infinity;
    for (const otherId of comp) {
      if (otherId === bus.ownerId) continue;
      const otherEl = ctx.doc.elements.get(otherId);
      if (otherEl?.kind !== 'node') continue;
      const op = ctx.positions.nodePositions.get(otherId);
      if (op === undefined || Math.abs(op.x - ownerPos.x) > 22) continue;
      const ext = nodeExtent(otherEl, ctx.resolveLabel);
      if (op.y < ownerPos.y) {
        minAllowedY = Math.max(minAllowedY, op.y + ext.bottom + 14);
      } else if (op.y > ownerPos.y) {
        maxAllowedY = Math.min(maxAllowedY, op.y - ext.top - 14);
      }
    }

    const canExtendUp = minTargetY < ownerPos.y - 12 && minAllowedY < ownerPos.y - BUS_OWNER_CLEARANCE;
    const canExtendDown = maxTargetY > ownerPos.y + 12 && maxAllowedY > ownerPos.y + BUS_OWNER_CLEARANCE;

    let points: Point[];
    let segIndex: number;
    let segStartY: number;
    let segEndY: number;
    let desiredYs: number[];

    if (!canExtendUp || minTargetY >= ownerPos.y - 12) {
      // Pure downward trunk (standard SCg comb): owner sits at the top.
      segIndex = 0;
      segStartY = ownerPos.y;
      desiredYs = entries.map((e) => Math.max(ownerPos.y + BUS_OWNER_CLEARANCE, e.target.y));
      for (let i = 1; i < desiredYs.length; i++) {
        if (desiredYs[i]! < desiredYs[i - 1]! + BUS_MIN_PORT_STEP) {
          desiredYs[i] = desiredYs[i - 1]! + BUS_MIN_PORT_STEP;
        }
      }
      segEndY = Math.max(
        ownerPos.y + BUS_MIN_LENGTH,
        desiredYs[desiredYs.length - 1]! + BUS_TAIL_PADDING,
        maxTargetY + BUS_TAIL_PADDING,
      );
      points = [
        { x: ownerPos.x, y: segStartY },
        { x: ownerPos.x, y: segEndY },
      ];
    } else if (!canExtendDown || maxTargetY <= ownerPos.y + 12) {
      // Pure upward trunk: owner sits at the bottom.
      segIndex = 0;
      segStartY = ownerPos.y;
      desiredYs = entries.map((e) => Math.min(ownerPos.y - BUS_OWNER_CLEARANCE, Math.max(minAllowedY, e.target.y)));
      for (let i = desiredYs.length - 2; i >= 0; i--) {
        if (desiredYs[i]! > desiredYs[i + 1]! - BUS_MIN_PORT_STEP) {
          desiredYs[i] = desiredYs[i + 1]! - BUS_MIN_PORT_STEP;
        }
      }
      segEndY = Math.min(
        ownerPos.y - BUS_MIN_LENGTH,
        desiredYs[0]! - BUS_TAIL_PADDING,
        Math.max(minAllowedY, minTargetY - BUS_TAIL_PADDING),
      );
      points = [
        { x: ownerPos.x, y: segStartY },
        { x: ownerPos.x, y: segEndY },
      ];
    } else {
      // Mixed up+down trunk: straight vertical bar passing through owner, clamped clear of column neighbors.
      segIndex = 1;
      const topLimit = Number.isFinite(minAllowedY) ? minAllowedY : -Infinity;
      desiredYs = entries.map((e) => {
        const clamped = Math.max(topLimit + BUS_TAIL_PADDING, Math.min(maxAllowedY - BUS_TAIL_PADDING, e.target.y));
        if (Math.abs(clamped - ownerPos.y) < BUS_OWNER_CLEARANCE) {
          return clamped < ownerPos.y ? ownerPos.y - BUS_OWNER_CLEARANCE : ownerPos.y + BUS_OWNER_CLEARANCE;
        }
        return clamped;
      });
      for (let i = 1; i < desiredYs.length; i++) {
        if (desiredYs[i]! < desiredYs[i - 1]! + BUS_MIN_PORT_STEP) {
          desiredYs[i] = desiredYs[i - 1]! + BUS_MIN_PORT_STEP;
        }
      }
      const topY = Math.max(topLimit, Math.min(ownerPos.y - BUS_OWNER_CLEARANCE, desiredYs[0]! - BUS_TAIL_PADDING));
      const botY = Math.max(ownerPos.y + BUS_OWNER_CLEARANCE, desiredYs[desiredYs.length - 1]! + BUS_TAIL_PADDING);
      segStartY = topY;
      segEndY = botY;
      points = [
        { x: ownerPos.x, y: ownerPos.y },
        { x: ownerPos.x, y: topY },
        { x: ownerPos.x, y: botY },
      ];
    }

    ctx.positions.busPoints.set(bus.id, points);
    const span = segEndY - segStartY;
    const rawTs = desiredYs.map((y) => {
      const t = Math.abs(span) > 1e-6 ? (y - segStartY) / span : 0.5;
      return Math.max(0.01, Math.min(0.99, t));
    });
    // Guarantee strictly distinct attachment fractions even on long trunks.
    const minStepT = Math.min(0.01, 0.85 / Math.max(1, rawTs.length));
    for (let i = 1; i < rawTs.length; i++) {
      if (rawTs[i]! <= rawTs[i - 1]! + 1e-4) {
        rawTs[i] = Math.min(0.99, rawTs[i - 1]! + minStepT);
      }
    }
    for (let i = rawTs.length - 2; i >= 0; i--) {
      if (rawTs[i]! >= rawTs[i + 1]! - 1e-4) {
        rawTs[i] = Math.max(0.01, rawTs[i + 1]! - minStepT);
      }
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const t = rawTs[i]!;
      const dot = segIndex + t;
      const point = { x: ownerPos.x, y: segStartY + span * t };
      const existing = attachments.get(entry.pair.id) ?? {};
      if (entry.side === 'begin') {
        attachments.set(entry.pair.id, { ...existing, beginDot: dot, beginPoint: point });
      } else {
        attachments.set(entry.pair.id, { ...existing, endDot: dot, endPoint: point });
      }
    }
  }

  return { busIds, attachments };
}

/** Fallback: shifts any bus not already auto-routed inside a component by its owner's delta. */
export function shiftUnroutedBuses(ctx: LayoutContext, routedBusIds: ReadonlySet<string>): void {
  for (const el of ctx.doc.elements.values()) {
    if (el.kind !== 'bus' || routedBusIds.has(el.id)) continue;
    const oldPos = ctx.origNodePos.get(el.ownerId);
    const newPos = ctx.positions.nodePositions.get(el.ownerId);
    if (newPos === undefined || !Number.isFinite(newPos.x) || !Number.isFinite(newPos.y)) continue;
    const allPtsFinite =
      el.points.length >= 2 && el.points.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
    if (oldPos !== undefined && Number.isFinite(oldPos.x) && Number.isFinite(oldPos.y) && allPtsFinite) {
      const dx = newPos.x - oldPos.x;
      const dy = newPos.y - oldPos.y;
      const shifted = el.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
      shifted[0] = { x: newPos.x, y: newPos.y };
      ctx.positions.busPoints.set(el.id, shifted);
    } else {
      ctx.positions.busPoints.set(el.id, [
        { x: newPos.x, y: newPos.y },
        { x: newPos.x, y: newPos.y + BUS_MIN_LENGTH },
      ]);
    }
  }
}
