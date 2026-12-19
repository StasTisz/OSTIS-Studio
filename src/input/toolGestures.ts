/*
 * Per-tool gesture dispatch: `startToolGesture` / `continueToolGesture` / `finishToolGesture`,
 * delegating gesture completion handlers to `toolFinishers.ts`.
 *
 * Every document change goes through `GestureHost.executeCommand` so undo/redo and
 * geometry invalidation stay centralised.
 */

import {
  AddElementCommand,
  MoveElementsCommand,
  MoveVertexCommand,
  SetPointsCommand,
  buildNode,
} from '../core/commands.ts';
import { busOfNode, childrenOf } from '../core/document.ts';
import type { Point, ScgDocument } from '../core/model.ts';
import { innermostContourAt } from '../rendering/geometry.ts';
import { findSnapTarget, hitErasableVertex, hitHandle, hitTest } from '../rendering/hitTest.ts';
import { panBy, screenToScene, type Viewport } from '../rendering/viewport.ts';
import { DRAG_THRESHOLD_PX, type GestureHost } from './gestureState.ts';
import {
  finishBusGesture,
  finishContourGesture,
  finishEraserGesture,
  finishPairGesture,
  scenePointOf,
  toleranceFor,
} from './toolFinishers.ts';
import type { PointerSample } from './types.ts';

/** Coalesced events of a sample as scene points (falls back to the sample position). */
function scenePointsOf(host: GestureHost, sample: PointerSample): Point[] {
  const raw =
    sample.coalesced !== undefined && sample.coalesced.length > 0 ? sample.coalesced : [{ x: sample.x, y: sample.y }];
  return raw.map((pt) => screenToScene(host.getViewport(), pt));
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

/** Begins a pointer interaction according to the active `EditorTool` (select, node, pair, bus, contour, eraser). */
export function startToolGesture(host: GestureHost, sample: PointerSample): void {
  const screenPt = { x: sample.x, y: sample.y };
  const scenePt = scenePointOf(host, sample);
  const tol = toleranceFor(host, sample.pointerType);
  const geom = host.getGeometry();
  const doc = host.getDocument();
  const hiddenIds = host.getHiddenIds();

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

      const hit = hitTest(doc, geom, scenePt, tol, { excludeIds: hiddenIds });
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
      const parentId = innermostContourAt(doc, scenePt, hiddenIds);
      const node = buildNode(doc, { scType: host.getActiveNodeType(), pos: scenePt, parentId });
      host.executeCommand(new AddElementCommand(node, 'Add node'));
      host.select([node.id]);
      host.notify();
      return;
    }

    case 'pair': {
      const beginSnap = findSnapTarget(doc, geom, scenePt, tol, hiddenIds);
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
      const hit = hitTest(doc, geom, scenePt, tol, { excludeIds: hiddenIds });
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
      const vertexHit = hitErasableVertex(doc, scenePt, tol, hiddenIds);
      const hitIds = new Set<string>();
      if (vertexHit === null) {
        const hit = hitTest(doc, geom, scenePt, tol, { excludeIds: hiddenIds });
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

/** Advances the active tool gesture on pointer movement, coalescing drags/vertex edits by `mergeKey`. */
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
      const doc = host.getDocument();
      const liveTargets = g.targets.filter((id) => doc.elements.has(id));
      if (liveTargets.length === 0) {
        host.setGesture(null);
        host.notify();
        return;
      }
      const scenePt = scenePointOf(host, sample);
      const dx = scenePt.x - g.lastScene.x;
      const dy = scenePt.y - g.lastScene.y;
      if (dx === 0 && dy === 0) return;
      g.lastScene = scenePt;
      host.executeCommand(new MoveElementsCommand(liveTargets, dx, dy, g.mergeKey));
      return;
    }

    case 'vertex': {
      const el = host.getDocument().elements.get(g.elementId);
      if (el === undefined || el.kind === 'node') {
        host.setGesture(null);
        host.notify();
        return;
      }
      const scenePt = scenePointOf(host, sample);
      const dx = scenePt.x - g.lastScene.x;
      const dy = scenePt.y - g.lastScene.y;
      if (dx === 0 && dy === 0) return;

      if (g.insertOnMove) {
        if (!g.inserted) {
          if (g.pointIndex < 0 || g.pointIndex > el.points.length) {
            host.setGesture(null);
            host.notify();
            return;
          }
          const nextPoints = el.points.map((p) => ({ x: p.x, y: p.y }));
          nextPoints.splice(g.pointIndex, 0, { x: scenePt.x, y: scenePt.y });
          g.inserted = true;
          g.lastScene = scenePt;
          host.executeCommand(new SetPointsCommand(g.elementId, nextPoints, g.mergeKey));
          return;
        }
        if (g.pointIndex < 0 || g.pointIndex >= el.points.length) {
          host.setGesture(null);
          host.notify();
          return;
        }
        const nextPoints = el.points.map((p) => ({ x: p.x, y: p.y }));
        nextPoints[g.pointIndex] = { x: scenePt.x, y: scenePt.y };
        g.lastScene = scenePt;
        host.executeCommand(new SetPointsCommand(g.elementId, nextPoints, g.mergeKey));
        return;
      }

      if (g.pointIndex < 0 || g.pointIndex >= el.points.length) {
        host.setGesture(null);
        host.notify();
        return;
      }
      g.lastScene = scenePt;
      host.executeCommand(new MoveVertexCommand(g.elementId, g.pointIndex, dx, dy, g.mergeKey));
      return;
    }

    case 'pair': {
      const pts = scenePointsOf(host, sample);
      for (const p of pts) g.strokeScene.push(p);
      const last = pts[pts.length - 1] ?? scenePointOf(host, sample);
      g.lastScene = last;
      const tol = toleranceFor(host, g.pointerKind);
      g.endSnap = findSnapTarget(host.getDocument(), host.getGeometry(), last, tol, host.getHiddenIds());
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
      const hiddenIds = host.getHiddenIds();
      for (const p of scenePointsOf(host, sample)) {
        const hit = hitTest(doc, geom, p, tol, { excludeIds: hiddenIds });
        if (hit !== null) g.hitIds.add(hit.elementId);
      }
      host.notify();
      return;
    }
  }
}

/* ------------------------------------------------------------- finish */

/** Finalizes and clears the active gesture on pointer-up, firing tap callbacks or element creation commands. */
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

/** Pan viewport helper kept exported for the controller's Space-pan path. */
export function panViewportBy(vp: Viewport, dxScreen: number, dyScreen: number): Viewport {
  return panBy(vp, dxScreen, dyScreen);
}
