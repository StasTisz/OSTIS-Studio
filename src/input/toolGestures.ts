/*
 * Per-tool gesture logic: `startToolGesture` / `continueToolGesture` / `finishToolGesture`,
 * transplanted verbatim from `EditorController` (which now only owns state and dispatch).
 *
 * Every document change still goes through `GestureHost.executeCommand` so undo/redo and
 * geometry invalidation stay centralised.
 */

import {
  AddElementCommand,
  MoveElementsCommand,
  MoveVertexCommand,
  SetParentCommand,
  SetPointsCommand,
  buildBus,
  buildContour,
  buildNode,
  buildPair,
  createDeleteCommand,
} from '../core/commands.ts';
import { NO_PARENT, busOfNode, childrenOf, nextId } from '../core/document.ts';
import { CompositeCommand, type ScgCommand } from '../core/history.ts';
import type { Point, ScgDocument, ScgElement } from '../core/model.ts';
import type { PointerKind } from '../core/pointer.ts';
import {
  pointInPolygon,
  pointOnPolyline,
  polygonArea,
  polygonBboxCenter,
  polylineLength,
} from '../rendering/geometry.ts';
import {
  DEFAULT_HIT_TOLERANCE_PX,
  findSnapTarget,
  hitErasableVertex,
  hitHandle,
  hitTest,
} from '../rendering/hitTest.ts';
import { panBy, screenToScene, type Viewport } from '../rendering/viewport.ts';
import { extractPairBendPoints, simplifyClosedPolygon, simplifyPolyline } from './simplify.ts';
import { DRAG_THRESHOLD_PX, type ActiveGesture, type GestureHost } from './gestureState.ts';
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

function toleranceFor(host: GestureHost, pointerKind: PointerKind): number {
  return DEFAULT_HIT_TOLERANCE_PX[pointerKind] / host.getViewport().zoom;
}

function scenePointOf(host: GestureHost, sample: PointerSample): Point {
  return screenToScene(host.getViewport(), { x: sample.x, y: sample.y });
}

/** Coalesced events of a sample as scene points (falls back to the sample position). */
function scenePointsOf(host: GestureHost, sample: PointerSample): Point[] {
  const raw =
    sample.coalesced !== undefined && sample.coalesced.length > 0 ? sample.coalesced : [{ x: sample.x, y: sample.y }];
  return raw.map((pt) => screenToScene(host.getViewport(), pt));
}

/** Innermost contour containing the point, `NO_PARENT` on free canvas (see `innermostContourAt`). */
function innermostContour(doc: ScgDocument, scenePoint: Point): string {
  let bestId = NO_PARENT;
  let bestArea = Infinity;
  for (const el of doc.elements.values()) {
    if (el.kind !== 'contour') continue;
    if (pointInPolygon(el.points, scenePoint)) {
      const area = polygonArea(el.points);
      if (area < bestArea) {
        bestArea = area;
        bestId = el.id;
      }
    }
  }
  return bestId;
}

/** Representative point of an element for contour-membership tests. */
function elementAnchor(el: ScgElement, pairPolylines: ReadonlyMap<string, readonly Point[]>): Point | null {
  switch (el.kind) {
    case 'node':
      return el.pos;
    case 'bus':
      return el.points[0] ?? null;
    case 'contour':
      return polygonBboxCenter(el.points);
    case 'pair': {
      const pts = pairPolylines.get(el.id);
      if (pts === undefined || pts.length < 2) return null;
      return pointOnPolyline(pts, (pts.length - 1) / 2);
    }
  }
}

/** Dragging a node takes its bus; dragging a contour takes everything inside it. */
function expandMoveTargets(doc: ScgDocument, seedIds: readonly string[]): string[] {
  const targets = new Set<string>();
  const visit = (id: string): void => {
    if (targets.has(id)) return;
    const el = doc.elements.get(id);
    if (el === undefined) return;
    targets.add(id);

    if (el.kind === 'node') {
      const bus = busOfNode(doc, el.id);
      if (bus !== undefined) visit(bus.id);
    } else if (el.kind === 'contour') {
      for (const child of childrenOf(doc, el.id)) {
        visit(child.id);
      }
    }
  };
  for (const id of seedIds) visit(id);
  return [...targets];
}

/* -------------------------------------------------------------- start */

export function startToolGesture(host: GestureHost, sample: PointerSample): void {
  const screenPt = { x: sample.x, y: sample.y };
  const scenePt = scenePointOf(host, sample);
  const tol = toleranceFor(host, sample.pointerType);
  const geom = host.getGeometry();
  const doc = host.getDocument();

  switch (host.getTool()) {
    case 'select': {
      const handle = hitHandle(doc, geom, host.getSelectedIds(), scenePt, tol);
      if (handle !== null && !sample.shiftKey) {
        host.setGesture({
          mode: 'vertex',
          pointerId: sample.pointerId,
          elementId: handle.elementId,
          pointIndex: handle.pointIndex,
          mergeKey: host.nextMergeKey('vertex'),
          insertOnMove: handle.kind === 'midpoint',
          inserted: false,
          lastScene: scenePt,
        });
        host.notify();
        return;
      }

      const hit = hitTest(doc, geom, scenePt, tol);
      if (hit === null) {
        if (!sample.shiftKey) host.clearSelection();
        host.setGesture({ mode: 'pan', pointerId: sample.pointerId, lastScreen: screenPt });
        host.notify();
        return;
      }
      if (sample.shiftKey) {
        host.toggleSelection(hit.elementId);
      } else if (!host.getSelectedIds().has(hit.elementId)) {
        host.select([hit.elementId]);
      }

      const targets = expandMoveTargets(doc, [...host.getSelectedIds()]);
      if (targets.length > 0) {
        host.setGesture({
          mode: 'drag',
          pointerId: sample.pointerId,
          tappedId: !sample.shiftKey && host.getSelectedIds().size === 1 ? hit.elementId : null,
          targets,
          mergeKey: host.nextMergeKey('drag'),
          startScreen: screenPt,
          moved: false,
          lastScene: scenePt,
        });
      }
      host.notify();
      return;
    }

    case 'node': {
      const parentId = innermostContour(doc, scenePt);
      const node = buildNode(doc, { scType: host.getActiveNodeType(), pos: scenePt, parentId });
      host.executeCommand(new AddElementCommand(node, 'Add node'));
      host.select([node.id]);
      host.notify();
      return;
    }

    case 'pair': {
      const beginSnap = findSnapTarget(doc, geom, scenePt, tol);
      if (beginSnap === null && !host.isAutoCreateNodesForPair()) return;
      host.setGesture({
        mode: 'pair',
        pointerId: sample.pointerId,
        pointerKind: sample.pointerType,
        beginSnap,
        beginRawScene: scenePt,
        strokeScene: [beginSnap ? beginSnap.point : scenePt],
        endSnap: null,
        lastScene: scenePt,
      });
      host.notify();
      return;
    }

    case 'bus': {
      const hit = hitTest(doc, geom, scenePt, tol);
      if (hit === null || hit.kind !== 'node') return;
      if (busOfNode(doc, hit.elementId) !== undefined) return;
      const owner = doc.elements.get(hit.elementId);
      if (owner?.kind !== 'node') return;
      host.setGesture({
        mode: 'bus',
        pointerId: sample.pointerId,
        ownerId: owner.id,
        parentId: owner.parentId,
        strokeScene: [{ x: owner.pos.x, y: owner.pos.y }],
      });
      host.notify();
      return;
    }

    case 'contour': {
      host.setGesture({
        mode: 'contour',
        pointerId: sample.pointerId,
        strokeScene: scenePointsOf(host, sample),
      });
      host.notify();
      return;
    }

    case 'eraser': {
      const vertexHit = hitErasableVertex(doc, scenePt, tol);
      const hitIds = new Set<string>();
      if (vertexHit === null) {
        const hit = hitTest(doc, geom, scenePt, tol);
        if (hit !== null) hitIds.add(hit.elementId);
      }
      host.setGesture({
        mode: 'eraser',
        pointerId: sample.pointerId,
        pointerKind: sample.pointerType,
        hitIds,
        ...(vertexHit !== null
          ? { vertexTarget: { elementId: vertexHit.elementId, pointIndex: vertexHit.pointIndex } }
          : {}),
      });
      host.notify();
      return;
    }
  }
}

/* ------------------------------------------------------------ continue */

export function continueToolGesture(host: GestureHost, sample: PointerSample): void {
  const g = host.getGesture();
  if (g === null) return;

  switch (g.mode) {
    case 'pan': {
      const dx = sample.x - g.lastScreen.x;
      const dy = sample.y - g.lastScreen.y;
      g.lastScreen = { x: sample.x, y: sample.y };
      host.setViewport(panBy(host.getViewport(), dx, dy));
      return;
    }

    case 'drag': {
      if (!g.moved) {
        if (Math.hypot(sample.x - g.startScreen.x, sample.y - g.startScreen.y) < DRAG_THRESHOLD_PX) return;
        g.moved = true;
      }
      const scenePt = scenePointOf(host, sample);
      const dx = scenePt.x - g.lastScene.x;
      const dy = scenePt.y - g.lastScene.y;
      if (dx === 0 && dy === 0) return;
      g.lastScene = scenePt;
      host.executeCommand(new MoveElementsCommand(g.targets, dx, dy, g.mergeKey));
      return;
    }

    case 'vertex': {
      const scenePt = scenePointOf(host, sample);
      const dx = scenePt.x - g.lastScene.x;
      const dy = scenePt.y - g.lastScene.y;
      if (dx === 0 && dy === 0) return;
      g.lastScene = scenePt;

      if (g.insertOnMove) {
        const el = host.getDocument().elements.get(g.elementId);
        if (el === undefined || el.kind === 'node') return;
        const nextPoints = el.points.map((p) => ({ x: p.x, y: p.y }));
        if (!g.inserted) {
          nextPoints.splice(g.pointIndex, 0, { x: scenePt.x, y: scenePt.y });
          g.inserted = true;
        } else {
          nextPoints[g.pointIndex] = { x: scenePt.x, y: scenePt.y };
        }
        host.executeCommand(new SetPointsCommand(g.elementId, nextPoints, g.mergeKey));
        return;
      }

      host.executeCommand(new MoveVertexCommand(g.elementId, g.pointIndex, dx, dy, g.mergeKey));
      return;
    }

    case 'pair': {
      const pts = scenePointsOf(host, sample);
      for (const p of pts) g.strokeScene.push(p);
      const last = pts[pts.length - 1] ?? scenePointOf(host, sample);
      g.lastScene = last;
      const tol = toleranceFor(host, g.pointerKind);
      g.endSnap = findSnapTarget(host.getDocument(), host.getGeometry(), last, tol);
      host.notify();
      return;
    }

    case 'bus': {
      for (const p of scenePointsOf(host, sample)) g.strokeScene.push(p);
      host.notify();
      return;
    }

    case 'contour': {
      for (const p of scenePointsOf(host, sample)) g.strokeScene.push(p);
      host.notify();
      return;
    }

    case 'eraser': {
      if (g.vertexTarget !== undefined) return;
      const tol = toleranceFor(host, g.pointerKind);
      const geom = host.getGeometry();
      const doc = host.getDocument();
      for (const p of scenePointsOf(host, sample)) {
        const hit = hitTest(doc, geom, p, tol);
        if (hit !== null) g.hitIds.add(hit.elementId);
      }
      host.notify();
      return;
    }
  }
}

/* ------------------------------------------------------------- finish */

export function finishToolGesture(host: GestureHost, sample: PointerSample): void {
  const g = host.getGesture();
  host.setGesture(null);
  if (g === null) return;

  switch (g.mode) {
    case 'pan':
    case 'vertex':
      host.notify();
      return;

    case 'drag': {
      host.notify();
      if (!g.moved && g.tappedId !== null) {
        host.fireElementTap(g.tappedId, { x: sample.x, y: sample.y });
      }
      return;
    }

    case 'pair':
      return finishPairGesture(host, sample, g);

    case 'bus':
      return finishBusGesture(host, g);

    case 'contour':
      return finishContourGesture(host, g);

    case 'eraser':
      return finishEraserGesture(host, g);
  }
}

/** Pair creation: snap-to-snap when both ends hit, otherwise auto-create the missing nodes. */
function finishPairGesture(host: GestureHost, sample: PointerSample, g: PairGesture): void {
  const doc = host.getDocument();
  const zoom = host.getViewport().zoom;
  const last = scenePointOf(host, sample);
  const tol = toleranceFor(host, g.pointerKind);
  const endSnap = findSnapTarget(doc, host.getGeometry(), last, tol) ?? g.endSnap;
  const startPt = g.beginSnap ? g.beginSnap.point : g.beginRawScene;
  const endPt = endSnap ? endSnap.point : last;
  const bendEps = PAIR_BEND_EPSILON_PX / zoom;

  if (g.beginSnap !== null && endSnap !== null) {
    // Ignore a micro-stroke on a single element (an accidental tap, not a self-loop).
    if (
      g.beginSnap.elementId === endSnap.elementId &&
      polylineLength(g.strokeScene) <= SELF_LOOP_MIN_STROKE_PX / zoom
    ) {
      host.notify();
      return;
    }
    const beginEl = doc.elements.get(g.beginSnap.elementId);
    const endEl = doc.elements.get(endSnap.elementId);
    const parentId =
      beginEl !== undefined && endEl !== undefined && beginEl.parentId === endEl.parentId
        ? beginEl.parentId
        : NO_PARENT;
    const bends = extractPairBendPoints(g.strokeScene, startPt, endPt, bendEps);
    const pair = buildPair(doc, {
      scType: host.getActivePairType(),
      beginId: g.beginSnap.elementId,
      endId: endSnap.elementId,
      beginDot: g.beginSnap.dot,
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
    if (g.beginSnap !== null) {
      beginId = g.beginSnap.elementId;
      beginDot = g.beginSnap.dot;
    } else {
      const newBegin = buildNode(
        doc,
        { scType: host.getActiveNodeType(), pos: startPt, parentId: innermostContour(doc, startPt) },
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
        { scType: host.getActiveNodeType(), pos: endPt, parentId: innermostContour(doc, endPt) },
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

function finishBusGesture(host: GestureHost, g: BusGesture): void {
  const zoom = host.getViewport().zoom;
  const simplified = simplifyPolyline(g.strokeScene, BUS_SIMPLIFY_EPSILON_PX / zoom);
  if (simplified.length >= 2 && polylineLength(simplified) >= BUS_MIN_STROKE_PX / zoom) {
    const bus = buildBus(host.getDocument(), { ownerId: g.ownerId, points: simplified, parentId: g.parentId });
    host.executeCommand(new AddElementCommand(bus, 'Add bus'));
    host.select([bus.id]);
  }
  host.notify();
}

function finishContourGesture(host: GestureHost, g: ContourGesture): void {
  const zoom = host.getViewport().zoom;
  const doc = host.getDocument();
  const poly = simplifyClosedPolygon(g.strokeScene, CONTOUR_SIMPLIFY_EPSILON_PX / zoom);
  if (poly.length >= 3 && polygonArea(poly) >= CONTOUR_MIN_AREA_PX) {
    const parentContourId = innermostContour(doc, polygonBboxCenter(poly));
    const contour = buildContour(doc, { points: poly, parentId: parentContourId });
    const commands: ScgCommand[] = [new AddElementCommand(contour)];
    const pairPolylines = host.getGeometry().pairPolylines;

    // Everything lying inside the stroke joins the new contour.
    for (const el of doc.elements.values()) {
      if (el.parentId !== parentContourId) continue;
      const anchor = elementAnchor(el, pairPolylines);
      if (anchor !== null && pointInPolygon(poly, anchor)) {
        commands.push(new SetParentCommand(el.id, contour.id));
      }
    }

    host.executeCommand(new CompositeCommand('Create contour', commands));
    host.select([contour.id]);
  }
  host.notify();
}

function finishEraserGesture(host: GestureHost, g: EraserGesture): void {
  const doc = host.getDocument();
  if (g.vertexTarget !== undefined) {
    const el = doc.elements.get(g.vertexTarget.elementId);
    if (el !== undefined && el.kind !== 'node' && g.vertexTarget.pointIndex < el.points.length) {
      const nextPoints = el.points.filter((_, idx) => idx !== g.vertexTarget!.pointIndex);
      host.executeCommand(new SetPointsCommand(el.id, nextPoints));
    }
    host.notify();
    return;
  }
  const validIds = [...g.hitIds].filter((id) => doc.elements.has(id));
  if (validIds.length > 0) {
    host.executeCommand(createDeleteCommand(doc, validIds));
  }
  host.notify();
}

/** Pan viewport helper kept exported for the controller's Space-pan path. */
export function panViewportBy(vp: Viewport, dxScreen: number, dyScreen: number): Viewport {
  return panBy(vp, dxScreen, dyScreen);
}
