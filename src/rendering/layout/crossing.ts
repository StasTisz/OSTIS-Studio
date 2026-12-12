/*
 * Bipartite edge-crossing counting (Fenwick tree) and Sugiyama crossing minimization via
 * alternating forward/backward barycenter sweeps paired with local adjacent transpositions.
 */

/** Directed unit-span edge between two adjacent Sugiyama layers. */
export interface StepEdge {
  readonly from: string;
  readonly to: string;
}

/**
 * Counts crossings between two adjacent layers given edge lists keyed by upper-layer node ID.
 * Uses a Fenwick tree for O(E log |lower|) inversion counting.
 */
export function countLayerCrossings(
  upper: readonly string[],
  lower: readonly string[],
  edgesFromUpper: ReadonlyMap<string, readonly string[]>,
): number {
  if (upper.length <= 1 || lower.length <= 1) return 0;
  const lowerPos = new Map<string, number>();
  for (let i = 0; i < lower.length; i++) lowerPos.set(lower[i]!, i);

  const n = lower.length;
  const tree = new Int32Array(n + 1);
  let inserted = 0;
  let crossings = 0;

  const queryPrefix = (idx: number): number => {
    let sum = 0;
    for (let k = idx; k > 0; k -= k & -k) sum += tree[k]!;
    return sum;
  };
  const add = (idx: number): void => {
    for (let k = idx; k <= n; k += k & -k) tree[k]! += 1;
  };

  const positions: number[] = [];
  for (const u of upper) {
    const targets = edgesFromUpper.get(u);
    if (targets === undefined || targets.length === 0) continue;
    positions.length = 0;
    for (const v of targets) {
      const p = lowerPos.get(v);
      if (p !== undefined) positions.push(p);
    }
    if (positions.length > 1) positions.sort((a, b) => a - b);
    for (const p of positions) {
      const oneBased = p + 1;
      crossings += inserted - queryPrefix(oneBased);
      add(oneBased);
      inserted += 1;
    }
  }
  return crossings;
}

/** Counts total crossings across all adjacent layer pairs. */
export function countTotalCrossings(
  layers: readonly (readonly string[])[],
  nextAdj: ReadonlyMap<string, readonly string[]>,
): number {
  let total = 0;
  for (let i = 0; i < layers.length - 1; i++) {
    total += countLayerCrossings(layers[i]!, layers[i + 1]!, nextAdj);
  }
  return total;
}

function countOrderedPairCrossings(
  firstAdj: readonly string[] | undefined,
  secondAdj: readonly string[] | undefined,
  posInLayer: ReadonlyMap<string, number>,
): number {
  if (firstAdj === undefined || secondAdj === undefined || firstAdj.length === 0 || secondAdj.length === 0) {
    return 0;
  }
  let count = 0;
  for (const p of firstAdj) {
    const posP = posInLayer.get(p);
    if (posP === undefined) continue;
    for (const q of secondAdj) {
      const posQ = posInLayer.get(q);
      if (posQ !== undefined && posP > posQ) count++;
    }
  }
  return count;
}

/**
 * Minimizes edge crossings across layered vertices (including dummy vertices) using up to
 * `maxSweeps` (>= 12 by default 16) alternating barycenter sweeps and local adjacent transposes.
 */
export function minimizeCrossings(
  initialLayers: readonly (readonly string[])[],
  stepEdges: readonly StepEdge[],
  layerOf: ReadonlyMap<string, number>,
  maxSweeps = 16,
): string[][] {
  const layers = initialLayers.map((layer) => [...layer]);
  if (layers.length <= 1 || stepEdges.length === 0) return layers;

  const nextAdj = new Map<string, string[]>();
  const prevAdj = new Map<string, string[]>();
  const appendUnique = (map: Map<string, string[]>, key: string, value: string): void => {
    let list = map.get(key);
    if (list === undefined) {
      list = [value];
      map.set(key, list);
    } else if (!list.includes(value)) {
      list.push(value);
    }
  };

  for (const edge of stepEdges) {
    const lf = layerOf.get(edge.from);
    const lt = layerOf.get(edge.to);
    if (lf === undefined || lt === undefined) continue;
    if (lt === lf + 1) {
      appendUnique(nextAdj, edge.from, edge.to);
      appendUnique(prevAdj, edge.to, edge.from);
    } else if (lf === lt + 1) {
      appendUnique(nextAdj, edge.to, edge.from);
      appendUnique(prevAdj, edge.from, edge.to);
    }
  }

  let bestLayers = layers.map((layer) => [...layer]);
  let bestCrossings = countTotalCrossings(bestLayers, nextAdj);
  if (bestCrossings === 0) return bestLayers;

  const posInLayer = new Map<string, number>();
  const syncPositions = (layerIdx: number): void => {
    const layer = layers[layerIdx]!;
    for (let i = 0; i < layer.length; i++) posInLayer.set(layer[i]!, i);
  };
  for (let li = 0; li < layers.length; li++) syncPositions(li);

  const transposeLayer = (li: number): void => {
    const layer = layers[li]!;
    if (layer.length <= 1 || layer.length > 120) return;
    for (let rep = 0; rep < 2; rep++) {
      let swapped = false;
      for (let i = 0; i < layer.length - 1; i++) {
        const u = layer[i]!;
        const v = layer[i + 1]!;
        const curCross =
          countOrderedPairCrossings(prevAdj.get(u), prevAdj.get(v), posInLayer) +
          countOrderedPairCrossings(nextAdj.get(u), nextAdj.get(v), posInLayer);
        const altCross =
          countOrderedPairCrossings(prevAdj.get(v), prevAdj.get(u), posInLayer) +
          countOrderedPairCrossings(nextAdj.get(v), nextAdj.get(u), posInLayer);
        if (altCross < curCross) {
          layer[i] = v;
          layer[i + 1] = u;
          posInLayer.set(v, i);
          posInLayer.set(u, i + 1);
          swapped = true;
        }
      }
      if (!swapped) break;
    }
  };

  let staleSweeps = 0;
  for (let pass = 0; pass < maxSweeps; pass++) {
    const forward = pass % 2 === 0;
    const refOffset = forward ? -1 : 1;
    const start = forward ? 1 : layers.length - 2;
    const end = forward ? layers.length : -1;
    const step = forward ? 1 : -1;

    for (let li = start; li !== end; li += step) {
      const refLayerIdx = li + refOffset;
      const refLen = layers[refLayerIdx]!.length;
      const layer = layers[li]!;
      if (layer.length <= 1) continue;

      const adjToRef = forward ? prevAdj : nextAdj;
      const scored = layer.map((id, idx) => {
        const neighbors = adjToRef.get(id);
        if (neighbors === undefined || neighbors.length === 0) {
          const fallback = ((idx + 0.5) * Math.max(1, refLen)) / layer.length;
          return { id, score: fallback, idx };
        }
        let sum = 0;
        let count = 0;
        for (const nb of neighbors) {
          const pos = posInLayer.get(nb);
          if (pos !== undefined) {
            sum += pos;
            count++;
          }
        }
        const score = count > 0 ? sum / count : ((idx + 0.5) * Math.max(1, refLen)) / layer.length;
        return { id, score, idx };
      });

      scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx));
      layers[li] = scored.map((item) => item.id);
      syncPositions(li);
      transposeLayer(li);
    }

    const totalCrossings = countTotalCrossings(layers, nextAdj);
    if (totalCrossings < bestCrossings) {
      bestCrossings = totalCrossings;
      bestLayers = layers.map((layer) => [...layer]);
      staleSweeps = 0;
      if (bestCrossings === 0) break;
    } else {
      staleSweeps += 1;
      if (staleSweeps >= 4) break;
    }
  }

  return bestLayers;
}
