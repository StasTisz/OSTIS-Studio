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

test('RG-M6: sceneToScreen/screenToScene reversibility across extreme zooms and invalid zoom guard', () => {
  const zooms = [0.1, 1, 8, 1e-6, 1e6];
  const points = [
    { x: 0, y: 0 },
    { x: 1234.5, y: -9876.5 },
    { x: -1e9, y: 1e9 },
  ];
  for (const zoom of zooms) {
    const vp = { panX: 37.25, panY: -81.5, zoom };
    for (const p of points) {
      const screen = sceneToScreen(vp, p);
      const back = screenToScene(vp, screen);
      const scale = Math.max(1, Math.abs(p.x), Math.abs(p.y), Math.abs(vp.panX / zoom), Math.abs(vp.panY / zoom));
      assert.ok(Math.abs(back.x - p.x) <= scale * 1e-9, `x drift at zoom=${zoom}: ${back.x} vs ${p.x}`);
      assert.ok(Math.abs(back.y - p.y) <= scale * 1e-9, `y drift at zoom=${zoom}: ${back.y} vs ${p.y}`);
    }
  }

  for (const badZoom of [0, -1, Number.NaN, Infinity]) {
    const out = screenToScene({ panX: 10, panY: 20, zoom: badZoom }, { x: 100, y: 200 });
    assert.ok(Number.isFinite(out.x) && Number.isFinite(out.y), `non-finite screenToScene for zoom=${badZoom}`);
  }
  assert.deepEqual(screenToScene(createViewport(), { x: Number.NaN, y: Infinity }), { x: 0, y: 0 });
});

test('RG-M6: fitBounds, zoomAt, panBy, and createViewport reject invalid/extreme inputs cleanly', () => {
  // 1. Negative / zero / NaN screen dimensions must return zero pan, never negative pan.
  assert.deepEqual(fitBounds(null, -800, -600), { panX: 0, panY: 0, zoom: 1 });
  assert.deepEqual(fitBounds({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, -800, -600), {
    panX: 0,
    panY: 0,
    zoom: 1,
  });
  assert.deepEqual(fitBounds({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, 0, 600), { panX: 0, panY: 0, zoom: 1 });
  assert.deepEqual(fitBounds({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, Number.NaN, 600), {
    panX: 0,
    panY: 0,
    zoom: 1,
  });

  // 2. Extreme coordinates causing pan overflow fall back to finite viewport.
  const hugeCenter = fitBounds({ minX: 8e307, minY: 0, maxX: 8e307, maxY: 0 }, 800, 600, 40, {
    minZoom: 4,
    maxZoom: 8,
  });
  assert.ok(Number.isFinite(hugeCenter.panX) && Number.isFinite(hugeCenter.panY) && Number.isFinite(hugeCenter.zoom));
  const fullRange = fitBounds({ minX: -1e308, minY: -1e308, maxX: 1e308, maxY: 1e308 }, 800, 600);
  assert.ok(Number.isFinite(fullRange.panX) && Number.isFinite(fullRange.panY) && Number.isFinite(fullRange.zoom));

  // 3. Inverted bounds (minX > maxX) normalize to positive extent instead of collapsing to contentW = 1.
  const inverted = fitBounds({ minX: 500, minY: 500, maxX: 100, maxY: 100 }, 800, 600, 40);
  const normal = fitBounds({ minX: 100, minY: 100, maxX: 500, maxY: 500 }, 800, 600, 40);
  assert.deepEqual(inverted, normal);

  // 4. NaN bounds & negative/NaN padding.
  const nanBounds = fitBounds({ minX: Number.NaN, minY: 0, maxX: 100, maxY: 100 }, 800, 600);
  assert.deepEqual(nanBounds, { panX: 400, panY: 300, zoom: 1 });
  const badPad = fitBounds({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, 800, 600, -50);
  const defaultPad = fitBounds({ minX: 0, minY: 0, maxX: 100, maxY: 100 }, 800, 600, 40);
  assert.deepEqual(badPad, defaultPad);

  // 5. zoomAt rejects factor <= 0, NaN, Infinity, vp.zoom <= 0, and non-finite anchor.
  const vp2 = createViewport({ panX: 10, panY: 20, zoom: 2 });
  assert.deepEqual(zoomAt(vp2, { x: 100, y: 100 }, 0), vp2);
  assert.deepEqual(zoomAt(vp2, { x: 100, y: 100 }, -2), vp2);
  assert.deepEqual(zoomAt(vp2, { x: 100, y: 100 }, Number.NaN), vp2);
  assert.deepEqual(zoomAt(vp2, { x: 100, y: 100 }, Infinity), vp2);
  assert.deepEqual(zoomAt(vp2, { x: Number.NaN, y: 100 }, 2), vp2);
  const badVp = { panX: 0, panY: 0, zoom: 0 };
  assert.deepEqual(zoomAt(badVp, { x: 100, y: 100 }, 2), badVp);

  // 6. panBy rejects NaN/Infinity/overflow.
  assert.deepEqual(panBy(vp2, Number.NaN, 10), vp2);
  assert.deepEqual(panBy(vp2, Infinity, 0), vp2);
  const bigPan = { panX: 1e308, panY: 0, zoom: 1 };
  assert.deepEqual(panBy(bigPan, 1e308, 0), bigPan);

  // 7. createViewport clamps inverted limits (maxZoom < minZoom) to minZoom.
  assert.deepEqual(createViewport({ zoom: 5 }, { minZoom: 2, maxZoom: 1 }), { panX: 0, panY: 0, zoom: 2 });
  assert.deepEqual(createViewport({ panX: Number.NaN, panY: Infinity, zoom: -3 }), { panX: 0, panY: 0, zoom: 0.1 });
});
