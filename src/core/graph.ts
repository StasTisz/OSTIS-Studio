/*
 * Deterministic graph utilities shared by the SCs resolver (`serialization/scs/resolve.ts`),
 * scene geometry (`rendering/geometry.ts`) and pair ordering. Pure ES2023, no dependencies.
 */

/** Result of deterministic topological sorting produced by `topoSort`. */
export interface TopoSortResult<T> {
  /** `nodes` reordered so that every node comes after all of its dependencies. */
  readonly ordered: T[];
  /** Nodes left out of `ordered` because they take part in a dependency cycle, in input order. */
  readonly cyclic: T[];
}

/**
 * Kahn's algorithm over `nodes`, kept deterministic: nodes with no pending dependency are
 * processed in input order, and a node's dependents are released in the order the edges were
 * declared. `depsOf(id)` lists the nodes `id` depends on; dependencies outside `nodes` are
 * ignored. O(V + E).
 */
export function topoSort<T>(nodes: readonly T[], depsOf: (id: T) => Iterable<T>): TopoSortResult<T> {
  const nodeSet = new Set(nodes);
  const uniqueNodes = [...nodeSet];
  const inDegree = new Map<T, number>();
  const dependentsOf = new Map<T, T[]>();

  for (const id of uniqueNodes) inDegree.set(id, 0);
  for (const id of uniqueNodes) {
    let count = 0;
    const seenDeps = new Set<T>();
    for (const dep of depsOf(id)) {
      if (!nodeSet.has(dep) || seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      count++;
      let dependents = dependentsOf.get(dep);
      if (dependents === undefined) {
        dependents = [];
        dependentsOf.set(dep, dependents);
      }
      dependents.push(id);
    }
    inDegree.set(id, count);
  }

  const queue: T[] = [];
  for (const id of uniqueNodes) {
    if (inDegree.get(id) === 0) queue.push(id);
  }

  const ordered: T[] = [];
  for (let qi = 0; qi < queue.length; qi++) {
    const id = queue[qi];
    if (id === undefined) continue;
    ordered.push(id);
    const dependents = dependentsOf.get(id);
    if (dependents === undefined) continue;
    for (const dependent of dependents) {
      const left = (inDegree.get(dependent) ?? 1) - 1;
      inDegree.set(dependent, left);
      if (left === 0) queue.push(dependent);
    }
  }

  const orderedSet = new Set(ordered);
  const cyclic = uniqueNodes.filter((id) => !orderedSet.has(id));
  return { ordered, cyclic };
}
