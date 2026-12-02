/*
 * Cycle-safe Left-to-Right layered placement of one connected component (Sugiyama framework):
 * DFS cycle breaking, longest-path layer assignment, barycenter crossing minimisation, column
 * widths from item footprints, and two barycenter passes of vertical alignment with strict
 * separation. Positions are local to the component, centred around (0, 0).
 */

import type { Point } from '../../core/model.ts';
import type { ExtentBox, PrimaryEdge } from './types.ts';

export function layoutComponentSugiyama(
  comp: readonly string[],
  edges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
  layerGapX: number,
  rowGapY: number,
): Map<string, Point> {
  const result = new Map<string, Point>();
  if (comp.length === 0) return result;
  if (comp.length === 1) {
    result.set(comp[0]!, { x: 0, y: 0 });
    return result;
  }

  const outAdj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const id of comp) {
    outAdj.set(id, []);
    inDegree.set(id, 0);
    outDegree.set(id, 0);
  }
  for (const e of edges) {
    if (e.from === e.to) continue;
    outAdj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    outDegree.set(e.from, (outDegree.get(e.from) ?? 0) + 1);
  }

  // Cycle breaking via deterministic DFS starting from roots (inDegree == 0), then highest net out-degree.
  const state = new Map<string, 'unvisited' | 'active' | 'done'>();
  const dagOut = new Map<string, string[]>();
  const dagIn = new Map<string, string[]>();
  const dagInDeg = new Map<string, number>();
  for (const id of comp) {
    state.set(id, 'unvisited');
    dagOut.set(id, []);
    dagIn.set(id, []);
    dagInDeg.set(id, 0);
  }

  const dfs = (u: string): void => {
    state.set(u, 'active');
    for (const v of outAdj.get(u) ?? []) {
      const st = state.get(v);
      if (st === 'active') continue; // drop back-edge for layering
      dagOut.get(u)?.push(v);
      dagIn.get(v)?.push(u);
      dagInDeg.set(v, (dagInDeg.get(v) ?? 0) + 1);
      if (st === 'unvisited') dfs(v);
    }
    state.set(u, 'done');
  };

  for (const id of comp) {
    if ((inDegree.get(id) ?? 0) === 0 && state.get(id) === 'unvisited') dfs(id);
  }
  const byNetDegree = [...comp].sort(
    (a, b) => (outDegree.get(b) ?? 0) - (inDegree.get(b) ?? 0) - ((outDegree.get(a) ?? 0) - (inDegree.get(a) ?? 0)),
  );
  for (const id of byNetDegree) {
    if (state.get(id) === 'unvisited') dfs(id);
  }

  // Topological longest-path layer assignment.
  const layerOf = new Map<string, number>();
  const remIn = new Map(dagInDeg);
  const q: string[] = [];
  for (const id of comp) {
    layerOf.set(id, 0);
    if ((remIn.get(id) ?? 0) === 0) q.push(id);
  }
  for (let qi = 0; qi < q.length; qi++) {
    const u = q[qi]!;
    const uLayer = layerOf.get(u) ?? 0;
    for (const v of dagOut.get(u) ?? []) {
      if ((layerOf.get(v) ?? 0) < uLayer + 1) {
        layerOf.set(v, uLayer + 1);
      }
      const nextDeg = (remIn.get(v) ?? 0) - 1;
      remIn.set(v, nextDeg);
      if (nextDeg === 0) q.push(v);
    }
  }

  let maxLayer = 0;
  for (const l of layerOf.values()) {
    if (l > maxLayer) maxLayer = l;
  }

  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of comp) {
    layers[layerOf.get(id) ?? 0]!.push(id);
  }

  // Crossing minimization: 4 barycenter sweeps (forward + backward).
  const allNeighbors = new Map<string, string[]>();
  for (const id of comp) allNeighbors.set(id, []);
  for (const e of edges) {
    if (e.from === e.to) continue;
    allNeighbors.get(e.from)?.push(e.to);
    allNeighbors.get(e.to)?.push(e.from);
  }

  const posInLayer = new Map<string, number>();
  const refreshLayerIndices = (): void => {
    for (const layer of layers) {
      for (let i = 0; i < layer.length; i++) posInLayer.set(layer[i]!, i);
    }
  };
  refreshLayerIndices();

  for (let pass = 0; pass < 4; pass++) {
    const indices =
      pass % 2 === 0
        ? Array.from({ length: layers.length }, (_, i) => i)
        : Array.from({ length: layers.length }, (_, i) => layers.length - 1 - i);
    const refOffset = pass % 2 === 0 ? -1 : 1;

    for (const li of indices) {
      const refLayer = li + refOffset;
      if (refLayer < 0 || refLayer >= layers.length) continue;
      const layer = layers[li]!;
      const scored = layer.map((id, idx) => {
        const refNeighbors = (allNeighbors.get(id) ?? []).filter((nb) => layerOf.get(nb) === refLayer);
        if (refNeighbors.length === 0) return { id, score: idx, idx };
        let sum = 0;
        for (const nb of refNeighbors) sum += posInLayer.get(nb) ?? 0;
        return { id, score: sum / refNeighbors.length, idx };
      });
      scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx));
      layers[li] = scored.map((s) => s.id);
      refreshLayerIndices();
    }
  }

  // Compute column X positions respecting node/contour widths and label footprints.
  const colX: number[] = new Array<number>(layers.length).fill(0);
  let prevRightEdge = 0;
  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li]!;
    let maxLeft = 16;
    let maxRight = 24;
    for (const id of layer) {
      const ext = extents.get(id);
      if (ext !== undefined) {
        if (ext.left > maxLeft) maxLeft = ext.left;
        if (ext.right > maxRight) maxRight = ext.right;
      }
    }
    const cx = li === 0 ? maxLeft : prevRightEdge + layerGapX + maxLeft;
    colX[li] = cx;
    prevRightEdge = cx + maxRight;
  }

  // Initial Y stacking centered around 0 per column, then 2 barycenter Y-alignment passes + overlap cleanup.
  const yOf = new Map<string, number>();
  const packColumn = (layer: readonly string[]): void => {
    let totalH = 0;
    for (let i = 0; i < layer.length; i++) {
      const ext = extents.get(layer[i]!) ?? { left: 16, right: 20, top: 20, bottom: 16 };
      totalH += ext.top + ext.bottom;
      if (i > 0) totalH += rowGapY;
    }
    let curY = -totalH / 2;
    for (const id of layer) {
      const ext = extents.get(id) ?? { left: 16, right: 20, top: 20, bottom: 16 };
      const cy = curY + ext.top;
      yOf.set(id, cy);
      curY = cy + ext.bottom + rowGapY;
    }
  };
  for (const layer of layers) packColumn(layer);

  for (let iter = 0; iter < 2; iter++) {
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li]!;
      if (layer.length <= 1) continue;
      // Nudge each node's y toward the average y of its neighbors in adjacent columns.
      for (const id of layer) {
        const adj = (allNeighbors.get(id) ?? []).filter((nb) => layerOf.get(nb) !== li);
        if (adj.length === 0) continue;
        let sum = 0;
        for (const nb of adj) sum += yOf.get(nb) ?? 0;
        yOf.set(id, sum / adj.length);
      }
      // Sweep top-to-bottom to enforce strict vertical separation.
      let minTopAllowed = -Infinity;
      for (const id of layer) {
        const ext = extents.get(id) ?? { left: 16, right: 20, top: 20, bottom: 16 };
        let cy = yOf.get(id) ?? 0;
        if (cy - ext.top < minTopAllowed) cy = minTopAllowed + ext.top;
        yOf.set(id, cy);
        minTopAllowed = cy + ext.bottom + rowGapY;
      }
    }
  }

  for (let li = 0; li < layers.length; li++) {
    const cx = colX[li] ?? 0;
    for (const id of layers[li]!) {
      result.set(id, { x: cx, y: yOf.get(id) ?? 0 });
    }
  }
  return result;
}
