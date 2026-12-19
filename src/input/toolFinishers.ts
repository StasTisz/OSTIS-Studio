/*
 * Tool gesture completion handlers (`finishPairGesture`, `finishBusGesture`, `finishContourGesture`,
 * `finishEraserGesture`) and shared coordinate/tolerance helpers for `toolGestures.ts`.
 */

import {
  AddElementCommand,
  SetParentCommand,
  SetPointsCommand,
  buildBus,
  buildContour,
  buildNode,
  buildPair,
  createDeleteCommand,
} from '../core/commands.ts';
import { NO_PARENT, busOfNode, nextId } from '../core/document.ts';
import { CompositeCommand, type ScgCommand } from '../core/history.ts';
import type { Point } from '../core/model.ts';
import type { PointerKind } from '../core/pointer.ts';
import {
  elementAnchorPoint,
  innermostContourAt,
  pointInPolygon,
  polygonArea,
  polygonBboxCenter,
  polylineLength,
} from '../rendering/geometry.ts';
import { DEFAULT_HIT_TOLERANCE_PX, findSnapTarget } from '../rendering/hitTest.ts';
import { screenToScene } from '../rendering/viewport.ts';
import type { ActiveGesture, GestureHost } from './gestureState.ts';
import { extractPairBendPoints, simplifyClosedPolygon, simplifyPolyline } from './simplify.ts';
import type { PointerSample } from './types.ts';

type PairGesture = Extract<ActiveGesture, { mode: 'pair' }>;
type BusGesture = Extract<ActiveGesture, { mode: 'bus' }>;
type ContourGesture = Extract<ActiveGesture, { mode: 'contour' }>;
type EraserGesture = Extract<ActiveGesture, { mode: 'eraser' }>;

const SELF_LOOP_MIN_STROKE_PX = 30;
const AUTO_NODE_MIN_STROKE_PX = 24;
const BUS_MIN_STROKE_PX = 20;
const CONTOUR_MIN_AREA_PX = 400;
const PAIR_BEND_EPSILON_PX = 6;
const BUS_SIMPLIFY_EPSILON_PX = 5;
const CONTOUR_SIMPLIFY_EPSILON_PX = 6;

/** Converts the device hit tolerance for `pointerKind` into scene units at the current zoom. */
export function toleranceFor(host: GestureHost, pointerKind: PointerKind): number {
  return DEFAULT_HIT_TOLERANCE_PX[pointerKind] / host.getViewport().zoom;
}

/** Converts a pointer sample's CSS screen coordinates into scene coordinates. */
export function scenePointOf(host: GestureHost, sample: PointerSample): Point {
  return screenToScene(host.getViewport(), { x: sample.x, y: sample.y });
}

/** Pair creation: snap-to-snap when both ends hit, otherwise auto-create the missing nodes. */
export function finishPairGesture(host: GestureHost, sample: PointerSample, g: PairGesture): void {
  const doc = host.getDocument();
  const hiddenIds = host.getHiddenIds();
  const zoom = host.getViewport().zoom;
  const last = scenePointOf(host, sample);
  const tol = toleranceFor(host, g.pointerKind);
  const beginSnap =
    g.beginSnap !== null && doc.elements.has(g.beginSnap.elementId) && !hiddenIds.has(g.beginSnap.elementId)
      ? g.beginSnap
      : null;
  if (g.beginSnap !== null && beginSnap === null) {
    host.notify();
    return;
  }
  const rawEndSnap = findSnapTarget(doc, host.getGeometry(), last, tol, hiddenIds) ?? g.endSnap;
  const endSnap =
    rawEndSnap !== null && doc.elements.has(rawEndSnap.elementId) && !hiddenIds.has(rawEndSnap.elementId)
      ? rawEndSnap
      : null;
  const startPt = beginSnap ? beginSnap.point : g.beginRawScene;
  const endPt = endSnap ? endSnap.point : last;
  const bendEps = PAIR_BEND_EPSILON_PX / zoom;

  if (beginSnap !== null && endSnap !== null) {
    // Ignore a micro-stroke on a single element (an accidental tap, not a self-loop).
    if (beginSnap.elementId === endSnap.elementId && polylineLength(g.strokeScene) <= SELF_LOOP_MIN_STROKE_PX / zoom) {
      host.notify();
      return;
    }
    const beginEl = doc.elements.get(beginSnap.elementId);
    const endEl = doc.elements.get(endSnap.elementId);
    if (beginEl === undefined || endEl === undefined) {
      host.notify();
      return;
    }
    const rawParentId = beginEl.parentId === endEl.parentId ? beginEl.parentId : NO_PARENT;
    const parentId =
      rawParentId !== NO_PARENT && doc.elements.get(rawParentId)?.kind === 'contour' ? rawParentId : NO_PARENT;
    const bends = extractPairBendPoints(g.strokeScene, startPt, endPt, bendEps);
    const pair = buildPair(doc, {
      scType: host.getActivePairType(),
      beginId: beginSnap.elementId,
      endId: endSnap.elementId,
      beginDot: beginSnap.dot,
      endDot: endSnap.dot,
      points: bends,
      parentId,
    });
    host.executeCommand(new AddElementCommand(pair, 'Add pair'));
    host.select([pair.id]);
    host.notify();
    return;
  }

  // Drawn into empty space: create the missing end nodes together with the pair (one undo step).
  if (
    host.isAutoCreateNodesForPair() &&
    Math.hypot(endPt.x - startPt.x, endPt.y - startPt.y) >= AUTO_NODE_MIN_STROKE_PX / zoom
  ) {
    let nextNumericId = Number(nextId(doc));
    const commands: ScgCommand[] = [];

    let beginId: string;
    let beginDot = 0;
    if (beginSnap !== null) {
      beginId = beginSnap.elementId;
      beginDot = beginSnap.dot;
    } else {
      const newBegin = buildNode(
        doc,
        { scType: host.getActiveNodeType(), pos: startPt, parentId: innermostContourAt(doc, startPt, hiddenIds) },
        String(nextNumericId++),
      );
      beginId = newBegin.id;
      commands.push(new AddElementCommand(newBegin));
    }

    let endId: string;
    let endDot = 0;
    if (endSnap !== null) {
      endId = endSnap.elementId;
      endDot = endSnap.dot;
    } else {
      const newEnd = buildNode(
        doc,
        { scType: host.getActiveNodeType(), pos: endPt, parentId: innermostContourAt(doc, endPt, hiddenIds) },
        String(nextNumericId++),
      );
      endId = newEnd.id;
      commands.push(new AddElementCommand(newEnd));
    }

    const bends = extractPairBendPoints(g.strokeScene, startPt, endPt, bendEps);
    const pair = buildPair(
      doc,
      {
        scType: host.getActivePairType(),
        beginId,
        endId,
        beginDot,
        endDot,
        points: bends,
      },
      String(nextNumericId++),
    );
    commands.push(new AddElementCommand(pair));
    host.executeCommand(new CompositeCommand('Create pair', commands));
    host.select([pair.id]);
    host.notify();
    return;
  }

  host.notify();
}

/** Simplifies a completed bus stroke via RDP and commits an `AddElementCommand` if long enough. */
export function finishBusGesture(host: GestureHost, g: BusGesture): void {
  const doc = host.getDocument();
  const owner = doc.elements.get(g.ownerId);
  if (owner?.kind !== 'node' || busOfNode(doc, owner.id) !== undefined) {
    host.notify();
    return;
  }
  const zoom = host.getViewport().zoom;
  const simplified = simplifyPolyline(g.strokeScene, BUS_SIMPLIFY_EPSILON_PX / zoom);
  if (simplified.length >= 2 && polylineLength(simplified) >= BUS_MIN_STROKE_PX / zoom) {
    const parentId =
      owner.parentId !== NO_PARENT && doc.elements.get(owner.parentId)?.kind === 'contour' ? owner.parentId : NO_PARENT;
    const bus = buildBus(doc, { ownerId: owner.id, points: simplified, parentId });
    host.executeCommand(new AddElementCommand(bus, 'Add bus'));
    host.select([bus.id]);
  }
  host.notify();
}

/** Simplifies a closed contour polygon, creates it, and reparents enclosed sibling elements inside it. */
export function finishContourGesture(host: GestureHost, g: ContourGesture): void {
  const zoom = host.getViewport().zoom;
  const doc = host.getDocument();
  const hiddenIds = host.getHiddenIds();
  const poly = simplifyClosedPolygon(g.strokeScene, CONTOUR_SIMPLIFY_EPSILON_PX / zoom);
  if (poly.length >= 3 && polygonArea(poly) >= CONTOUR_MIN_AREA_PX) {
    const parentContourId = innermostContourAt(doc, polygonBboxCenter(poly), hiddenIds);
    const contour = buildContour(doc, { points: poly, parentId: parentContourId });
    const commands: ScgCommand[] = [new AddElementCommand(contour)];
    const geom = host.getGeometry();

    // Everything visible lying inside the stroke joins the new contour.
    for (const el of doc.elements.values()) {
      if (el.parentId !== parentContourId || hiddenIds.has(el.id)) continue;
      const anchor = elementAnchorPoint(el, geom);
      if (anchor !== null && pointInPolygon(poly, anchor)) {
        commands.push(new SetParentCommand(el.id, contour.id));
      }
    }

    host.executeCommand(new CompositeCommand('Create contour', commands));
    host.select([contour.id]);
  }
  host.notify();
}

/** Commits an eraser gesture by deleting either the targeted bend vertex or all swept elements. */
export function finishEraserGesture(host: GestureHost, g: EraserGesture): void {
  const doc = host.getDocument();
  const hiddenIds = host.getHiddenIds();
  if (g.vertexTarget !== undefined) {
    if (hiddenIds.has(g.vertexTarget.elementId)) {
      host.notify();
      return;
    }
    const el = doc.elements.get(g.vertexTarget.elementId);
    const minPoints = el?.kind === 'contour' ? 3 : el?.kind === 'bus' ? 2 : 0;
    if (
      el !== undefined &&
      el.kind !== 'node' &&
      g.vertexTarget.pointIndex >= 0 &&
      g.vertexTarget.pointIndex < el.points.length &&
      el.points.length > minPoints
    ) {
      const nextPoints = el.points.filter((_, idx) => idx !== g.vertexTarget!.pointIndex);
      host.executeCommand(new SetPointsCommand(el.id, nextPoints));
    }
    host.notify();
    return;
  }
  const validIds = [...g.hitIds].filter((id) => doc.elements.has(id) && !hiddenIds.has(id));
  if (validIds.length > 0) {
    host.executeCommand(createDeleteCommand(doc, validIds));
  }
  host.notify();
}
