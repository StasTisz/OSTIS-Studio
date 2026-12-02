import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('simplifyClosedPolygon simplifies closed hand strokes and rejects degenerate shapes', () => {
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

test('extractPairBendPoints yields [] for straight lines and keeps bends for curved strokes', () => {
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
});
