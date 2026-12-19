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
  const { ordered, cyclic } = topoSort(['n', 'm', 'r'], (id) => deps.get(id) ?? []);
  assert.deepEqual(ordered, ['r', 'n', 'm']);
  assert.deepEqual(cyclic, []);
});

test('topoSort handles empty graph, diamond DAG, and disconnected components', () => {
  const empty = topoSort<string>([], () => []);
  assert.deepEqual(empty, { ordered: [], cyclic: [] });

  // Diamond: d depends on b and c; both b and c depend on a. Plus disconnected component e -> f.
  const deps = new Map<string, string[]>([
    ['d', ['b', 'c']],
    ['b', ['a']],
    ['c', ['a']],
    ['a', []],
    ['f', ['e']],
    ['e', []],
  ]);
  const diamond = topoSort(['d', 'b', 'c', 'a', 'f', 'e'], (id) => deps.get(id) ?? []);
  assert.deepEqual(diamond.cyclic, []);
  assert.deepEqual(diamond.ordered, ['a', 'e', 'b', 'c', 'f', 'd']);
});

test('topoSort detects self-loops, 3-cycles, and downstream nodes blocked by cycles', () => {
  // Self-loop `s -> s` blocks `afterSelf -> s`.
  const selfDeps = new Map<string, string[]>([
    ['afterSelf', ['s']],
    ['s', ['s']],
    ['ok', []],
  ]);
  const selfRes = topoSort(['afterSelf', 's', 'ok'], (id) => selfDeps.get(id) ?? []);
  assert.deepEqual(selfRes.ordered, ['ok']);
  assert.deepEqual(selfRes.cyclic, ['afterSelf', 's']);

  // 3-cycle `c1 -> c2 -> c3 -> c1` with upstream `root` and downstream `tail -> c2`.
  const threeCycleDeps = new Map<string, string[]>([
    ['tail', ['c2']],
    ['c1', ['c2', 'root']],
    ['c2', ['c3']],
    ['c3', ['c1']],
    ['root', []],
  ]);
  const threeRes = topoSort(['tail', 'c1', 'c2', 'c3', 'root'], (id) => threeCycleDeps.get(id) ?? []);
  assert.deepEqual(threeRes.ordered, ['root']);
  assert.deepEqual(threeRes.cyclic, ['tail', 'c1', 'c2', 'c3']);
});

test('C4: topoSort deduplicates repeated entries in nodes and depsOf without hiding cycles', () => {
  // Reproducer from C4: duplicate `a` must not double-decrement `inDegree` of `c` and hide `b <-> c`.
  const cycleDeps: Record<string, string[]> = { a: [], b: ['c'], c: ['a', 'b'] };
  let calls = 0;
  const cycleRes = topoSort(['a', 'a', 'b', 'c', 'b'], (id) => {
    calls++;
    return cycleDeps[id] ?? [];
  });
  assert.equal(calls, 3, 'depsOf must be invoked exactly once per unique node');
  assert.deepEqual(cycleRes.ordered, ['a']);
  assert.deepEqual(cycleRes.cyclic, ['b', 'c']);

  // Duplicate edges returned by `depsOf` must preserve DAG order and never duplicate output entries.
  const dupEdgeDeps = new Map<string, string[]>([
    ['a', []],
    ['b', ['a', 'a', 'a']],
    ['c', ['b', 'a', 'b']],
  ]);
  const dupRes = topoSort(['c', 'b', 'a', 'c'], (id) => dupEdgeDeps.get(id) ?? []);
  assert.deepEqual(dupRes.cyclic, []);
  assert.deepEqual(dupRes.ordered, ['a', 'b', 'c']);
});

test('topoSort scales linearly O(V + E) on 12,000-node DAG by exact depsOf call count', () => {
  const count = 12_000;
  // Reverse input order to force non-trivial topological reordering without stack recursion.
  const nodes: number[] = [];
  for (let i = count - 1; i >= 0; i--) nodes.push(i);

  let depsCalls = 0;
  const { ordered, cyclic } = topoSort(nodes, (id) => {
    depsCalls++;
    if (id === 0) return [];
    // Each node depends on its immediate predecessor and a skip predecessor (E ≈ 2V).
    return id >= 2 ? [id - 1, id - 2] : [id - 1];
  });

  assert.equal(depsCalls, count, 'depsOf must be called strictly once per node (O(V + E))');
  assert.deepEqual(cyclic, []);
  assert.equal(ordered.length, count);

  const pos = new Int32Array(count);
  for (let i = 0; i < count; i++) pos[ordered[i]!] = i;
  for (let id = 1; id < count; id++) {
    assert.ok(pos[id - 1]! < pos[id]!, `dependency ${id - 1} must precede ${id}`);
    if (id >= 2) {
      assert.ok(pos[id - 2]! < pos[id]!, `skip dependency ${id - 2} must precede ${id}`);
    }
  }
});
