import assert from 'node:assert/strict';
import { test } from 'node:test';
import { topoSort } from '../src/core/graph.ts';

test('topoSort orders nodes after their dependencies and is deterministic on ties', () => {
  // Nodes with no pending dependency are released in input order, dependents in declaration order:
  // `a` first, then `b` and `d` (both depend on `a`), then `c`.
  const { ordered, cyclic } = topoSort(
    ['c', 'a', 'b', 'd'],
    (id) => ({ a: [], b: ['a'], c: ['b'], d: ['a'] })[id] ?? [],
  );
  assert.deepEqual(cyclic, []);
  assert.deepEqual(ordered, ['a', 'b', 'd', 'c']);
});

test('topoSort ignores dependencies outside the node set and reports cycles in input order', () => {
  const deps = new Map<string, string[]>([
    ['x', ['ghost', 'y']],
    ['y', ['x']],
    ['z', []],
  ]);
  const { ordered, cyclic } = topoSort(['x', 'y', 'z'], (id) => deps.get(id) ?? []);
  assert.deepEqual(ordered, ['z']);
  assert.deepEqual(cyclic, ['x', 'y']);
});

test('topoSort releases dependents in declaration order', () => {
  // Both `m` and `n` depend on `r`; `n` was declared first among the dependents of `r`.
  const deps = new Map<string, string[]>([
    ['n', ['r']],
    ['m', ['r']],
    ['r', []],
  ]);
  const { ordered } = topoSort(['n', 'm', 'r'], (id) => deps.get(id) ?? []);
  assert.deepEqual(ordered, ['r', 'n', 'm']);
});
