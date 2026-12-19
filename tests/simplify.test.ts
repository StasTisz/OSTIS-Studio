import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Point } from '../src/core/model.ts';
import { extractPairBendPoints, simplifyClosedPolygon, simplifyPolyline } from '../src/input/simplify.ts';

test('simplifyPolyline reduces noisy straight and L-shaped strokes', () => {
  const straight = [
    { x: 0, y: 0 },
    { x: 25, y: 1.5 },
    { x: 50, y: -1 },
    { x: 75, y: 0.8 },
    { x: 100, y: 0 },
  ];
  assert.deepEqual(simplifyPolyline(straight, 3), [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
  ]);

  const lShape = [
    { x: 0, y: 0 },
    { x: 40, y: 0.5 },
    { x: 80, y: 0 },
    { x: 80, y: 45 },
    { x: 80, y: 90 },
  ];
  assert.deepEqual(simplifyPolyline(lShape, 3), [
    { x: 0, y: 0 },
    { x: 80, y: 0 },
    { x: 80, y: 90 },
  ]);
});

test('simplifyPolyline handles boundary lengths (0/1/2), coincident/collinear points, and epsilon <= 0 / NaN / Infinity', () => {
  assert.deepEqual(simplifyPolyline([], 5), []);
  assert.deepEqual(simplifyPolyline([{ x: 10, y: 20 }], 5), [{ x: 10, y: 20 }]);
  assert.deepEqual(
    simplifyPolyline(
      [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
      5,
    ),
    [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
    ],
  );

  // Coincident points collapse to endpoints (distance = 0 <= eps).
  assert.deepEqual(
    simplifyPolyline(
      [
        { x: 5, y: 5 },
        { x: 5, y: 5 },
        { x: 5, y: 5 },
      ],
      0,
    ),
    [
      { x: 5, y: 5 },
      { x: 5, y: 5 },
    ],
  );

  // Collinear interior points with epsilon = 0 are eliminated (distance === 0, not > 0), while non-collinear bends are kept.
  const zig: Point[] = [
    { x: 0, y: 0 },
    { x: 25, y: 0 },
    { x: 50, y: 10 },
    { x: 75, y: 5 },
    { x: 100, y: 0 },
  ];
  const expectedAtZero = [
    { x: 0, y: 0 },
    { x: 25, y: 0 },
    { x: 50, y: 10 },
    { x: 100, y: 0 },
  ];
  assert.deepEqual(simplifyPolyline(zig, 0), expectedAtZero);
  assert.deepEqual(simplifyPolyline(zig, -10), expectedAtZero, 'negative epsilon normalizes to 0');
  assert.deepEqual(
    simplifyPolyline(zig, Number.NaN),
    expectedAtZero,
    'NaN epsilon must not collapse curve to 2 points',
  );
  assert.deepEqual(
    simplifyPolyline(zig, Number.POSITIVE_INFINITY),
    expectedAtZero,
    'Infinity epsilon normalizes to 0 (non-finite guard)',
  );
});

test('simplifyPolyline filters non-finite points and preserves bends at extreme coordinates (1e200, 1e308)', () => {
  const dirty: Point[] = [
    { x: Number.NaN, y: 0 },
    { x: 0, y: 0 },
    { x: Number.POSITIVE_INFINITY, y: 10 },
    { x: 50, y: 40 },
    { x: 60, y: Number.NEGATIVE_INFINITY },
    { x: 100, y: 0 },
  ];
  assert.deepEqual(simplifyPolyline(dirty, 2), [
    { x: 0, y: 0 },
    { x: 50, y: 40 },
    { x: 100, y: 0 },
  ]);
  assert.deepEqual(
    simplifyPolyline(
      [
        { x: Number.NaN, y: Number.NaN },
        { x: Number.POSITIVE_INFINITY, y: 0 },
      ],
      2,
    ),
    [],
  );

  // IN-M6: 1e200 overflows naive dx*dx + dy*dy -> Infinity -> t = NaN.
  const huge: Point[] = [
    { x: 0, y: 0 },
    { x: 0.5e200, y: 0.5e200 },
    { x: 1e200, y: 0 },
  ];
  const hugeRes = simplifyPolyline(huge, 1);
  assert.equal(hugeRes.length, 3, 'bend at 1e200 must be preserved without overflow');
  assert.deepEqual(hugeRes[1], { x: 0.5e200, y: 0.5e200 });

  // Extreme ~1e308 coordinates triggering the rescaled distance path.
  const extreme: Point[] = [
    { x: -1e308, y: 0 },
    { x: 0, y: 0.5e308 },
    { x: 1e308, y: 0 },
  ];
  const extremeRes = simplifyPolyline(extreme, 1);
  assert.equal(extremeRes.length, 3, 'bend at 1e308 must be preserved without Infinity');

  // Finite segment length with overflowing p-a delta (px0 = +Infinity) must project onto endpoint b (t = 1), not a (t = 0).
  const overflowProj: Point[] = [
    { x: -1e308, y: 0 },
    { x: 1e308, y: 0 },
    { x: -0.1e308, y: 0 },
  ];
  assert.equal(
    simplifyPolyline(overflowProj, 1.2e308).length,
    2,
    'distance from (1e308,0) to endpoint (-0.1e308,0) is 1.1e308 < 1.2e308 and must simplify cleanly',
  );
});

test('simplifyClosedPolygon simplifies hand strokes, handles self-intersection/NaN, and rejects degenerate shapes', () => {
  const rectStroke = [
    { x: 0, y: 0 },
    { x: 50, y: 1 },
    { x: 100, y: 0 },
    { x: 101, y: 50 },
    { x: 100, y: 100 },
    { x: 50, y: 99 },
    { x: 0, y: 100 },
    { x: 1, y: 50 },
    { x: 2, y: 2 },
  ];
  const poly = simplifyClosedPolygon(rectStroke, 4);
  assert.equal(poly.length, 4);

  // NaN epsilon must not collapse a valid polygon to empty.
  const polyNanEps = simplifyClosedPolygon(rectStroke, Number.NaN);
  assert.ok(polyNanEps.length >= 4);

  // Non-finite points are filtered out before closing/simplification.
  const dirtyPoly = simplifyClosedPolygon([{ x: Number.NaN, y: 0 }, ...rectStroke, { x: 0, y: Infinity }], 4);
  assert.equal(dirtyPoly.length, 4);

  // Self-intersecting figure-8 stroke returns a finite >= 4-vertex polygon without throwing.
  const figure8: Point[] = [
    { x: 0, y: 0 },
    { x: 100, y: 100 },
    { x: 100, y: 0 },
    { x: 0, y: 100 },
    { x: 1, y: 1 },
  ];
  const figPoly = simplifyClosedPolygon(figure8, 2);
  assert.equal(figPoly.length, 4);
  for (const p of figPoly) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
  }

  // Degenerate / too few points / collinear line return [].
  assert.deepEqual(simplifyClosedPolygon([], 4), []);
  assert.deepEqual(
    simplifyClosedPolygon(
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
      4,
    ),
    [],
  );
  assert.deepEqual(
    simplifyClosedPolygon(
      [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 100, y: 0 },
      ],
      1,
    ),
    [],
  );
  assert.deepEqual(
    simplifyClosedPolygon(
      [
        { x: 0, y: 0 },
        { x: 2, y: 2 },
        { x: 1, y: 1 },
      ],
      4,
    ),
    [],
  );
});

test('extractPairBendPoints yields [] for straight or non-finite endpoints and keeps bends for curved strokes', () => {
  const start = { x: 0, y: 0 };
  const end = { x: 100, y: 0 };

  assert.deepEqual(
    extractPairBendPoints(
      [
        { x: 30, y: 1.5 },
        { x: 70, y: -1.5 },
      ],
      start,
      end,
      4,
    ),
    [],
  );

  const curved = extractPairBendPoints(
    [
      { x: 25, y: 20 },
      { x: 50, y: 40 },
      { x: 75, y: 20 },
    ],
    start,
    end,
    5,
  );
  assert.ok(curved.length >= 1);
  assert.ok(curved.some((p) => p.y >= 20));

  // Non-finite start/end returns [] safely; non-finite interior points are filtered.
  assert.deepEqual(extractPairBendPoints([{ x: 50, y: 30 }], { x: Number.NaN, y: 0 }, end, 4), []);
  assert.deepEqual(extractPairBendPoints([{ x: 50, y: 30 }], start, { x: 100, y: Infinity }, 4), []);
  const filteredBends = extractPairBendPoints(
    [
      { x: Number.NaN, y: 10 },
      { x: 50, y: 40 },
      { x: Infinity, y: 0 },
    ],
    start,
    end,
    4,
  );
  assert.deepEqual(filteredBends, [{ x: 50, y: 40 }]);
});

test('IN-C7: iterative RDP handles 16_000-point zigzag in simplifyPolyline and simplifyClosedPolygon without stack overflow', () => {
  const count = 16_000;
  // Worst-case monotone/zigzag input that previously overflowed the JS call stack with recursive rdpRange.
  const zigzag: Point[] = [];
  for (let i = 0; i < count; i++) {
    zigzag.push({ x: i * 10, y: i % 2 === 0 ? 0 : 100 });
  }
  const polyRes = simplifyPolyline(zigzag, 1);
  assert.equal(polyRes.length, count, 'all zigzag peaks exceed epsilon=1 and must survive iteratively');
  assert.deepEqual(polyRes[0], zigzag[0]);
  assert.deepEqual(polyRes[polyRes.length - 1], zigzag[count - 1]);

  // High epsilon collapses the 16_000-point zigzag cleanly to its 2 endpoints.
  assert.deepEqual(simplifyPolyline(zigzag, 200), [zigzag[0], zigzag[count - 1]]);

  // Closed polygon with 16_000 points around a noisy circle + zigzag boundary.
  const closedRing: Point[] = [];
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const r = i % 2 === 0 ? 500 : 520;
    closedRing.push({ x: Math.cos(angle) * r, y: Math.sin(angle) * r });
  }
  const closedRes = simplifyClosedPolygon(closedRing, 5);
  assert.ok(closedRes.length >= 100, `expected high-detail simplified polygon, got ${closedRes.length}`);
  for (const pt of closedRes) {
    assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y));
  }
});
