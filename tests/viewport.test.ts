import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createViewport, fitBounds, panBy, sceneToScreen, screenToScene, zoomAt } from '../src/rendering/viewport.ts';

test('sceneToScreen and screenToScene round-trip', () => {
  const vp = createViewport({ panX: 120, panY: -40, zoom: 2.5 });
  const scenePt = { x: 42, y: -18 };
  const screenPt = sceneToScreen(vp, scenePt);
  assert.deepEqual(screenPt, { x: 225, y: -85 });
  assert.deepEqual(screenToScene(vp, screenPt), scenePt);
});

test('zoomAt keeps anchor scene point fixed and clamps zoom limits', () => {
  const vp = createViewport({ panX: 50, panY: 80, zoom: 1.5 });
  const anchor = { x: 320, y: 240 };
  const sceneBefore = screenToScene(vp, anchor);

  const zoomedIn = zoomAt(vp, anchor, 2);
  assert.equal(zoomedIn.zoom, 3);
  const sceneAfter = screenToScene(zoomedIn, anchor);
  assert.ok(Math.abs(sceneAfter.x - sceneBefore.x) < 1e-9);
  assert.ok(Math.abs(sceneAfter.y - sceneBefore.y) < 1e-9);

  const clampedHigh = zoomAt(vp, anchor, 100, { maxZoom: 6 });
  assert.equal(clampedHigh.zoom, 6);

  const clampedLow = zoomAt(vp, anchor, 0.001, { minZoom: 0.25 });
  assert.equal(clampedLow.zoom, 0.25);
});

test('panBy shifts viewport in screen pixels', () => {
  const vp = createViewport({ panX: 10, panY: 20, zoom: 2 });
  const panned = panBy(vp, 30, -15);
  assert.deepEqual(panned, { panX: 40, panY: 5, zoom: 2 });
});

test('fitBounds centers content and handles empty or degenerate bounds', () => {
  const fitted = fitBounds({ minX: 100, minY: 100, maxX: 500, maxY: 300 }, 1000, 600, 50);
  const topLeft = sceneToScreen(fitted, { x: 100, y: 100 });
  const bottomRight = sceneToScreen(fitted, { x: 500, y: 300 });
  assert.ok(topLeft.x >= 50 - 1e-6 && topLeft.y >= 50 - 1e-6);
  assert.ok(bottomRight.x <= 950 + 1e-6 && bottomRight.y <= 550 + 1e-6);
  // Center of bounds maps to center of screen.
  const center = sceneToScreen(fitted, { x: 300, y: 200 });
  assert.ok(Math.abs(center.x - 500) < 1e-6 && Math.abs(center.y - 300) < 1e-6);

  const empty = fitBounds(null, 800, 600);
  assert.deepEqual(empty, { panX: 400, panY: 300, zoom: 1 });

  const singlePt = fitBounds({ minX: 50, minY: 50, maxX: 50, maxY: 50 }, 800, 600);
  assert.ok(Number.isFinite(singlePt.zoom) && singlePt.zoom > 0);
});
