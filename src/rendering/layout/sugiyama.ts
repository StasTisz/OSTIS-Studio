/*
 * Cycle-safe Left-to-Right Sugiyama layout for one connected component:
 * 1) Deterministic DFS cycle breaking & longest-path layering
 * 2) Multi-column block folding for large homogeneous leaf fan-outs (`leafGrid.ts`)
 * 3) Dummy-vertex corridor subdivision (`dummyRouting.ts`) + 16-sweep crossing minimization (`crossing.ts`)
 * 4) Extent-aware column X spacing & symmetric median Y-alignment with bidirectional compaction
 * 5) Leaf-grid unpacking, simplified dummy polylines, perimeter back-edges & same-layer arcs
 */

import type { Point } from '../../core/model.ts';
import { minimizeCrossings } from './crossing.ts';
import {
  DUMMY_PREFIX,
  extractLongEdgePolylines,
  routeBackEdges,
  routeSameLayerEdges,
  subdivideLongEdges,
} from './dummyRouting.ts';
import { LEAF_GRID_PREFIX, foldLargeLeafFanouts, unpackLeafGrids } from './leafGrid.ts';
import type { ExtentBox, PrimaryEdge, SugiyamaResult } from './types.ts';

const FALLBACK_EXTENT: ExtentBox = { left: 16, right: 20, top: 20, bottom: 16 };

function uniqueSyntheticPrefix(basePrefix: string, existingIds: readonly string[]): string {
  let prefix = basePrefix;
  let salt = 0;
  for (;;) {
    let collides = false;
    for (const id of existingIds) {
      if (id.startsWith(prefix)) {
        collides = true;
        break;
      }
    }
    if (!collides) return prefix;
    prefix = `${basePrefix}${salt++}_`;
  }
}

interface DagBuildResult {
  readonly layerOf: Map<string, number>;
  readonly forwardEdges: PrimaryEdge[];
  readonly perimeterBackEdges: PrimaryEdge[];
  readonly sameLayerEdges: PrimaryEdge[];
  readonly backEdgeIds: Set<string>;
}

function breakCyclesAndAssignLayers(comp: readonly string[], edges: readonly PrimaryEdge[]): DagBuildResult {
  const outAdj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  for (const id of comp) {
    outAdj.set(id, []);
    inDegree.set(id, 0);
    outDegree.set(id, 0);
  }
  const directedPairs = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    directedPairs.add(`${e.from}\0${e.to}`);
    outAdj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    outDegree.set(e.from, (outDegree.get(e.from) ?? 0) + 1);
  }

  const state = new Map<string, 'unvisited' | 'active' | 'done'>();
  const dagOut = new Map<string, string[]>();
  const dagInDeg = new Map<string, number>();
  for (const id of comp) {
    state.set(id, 'unvisited');
    dagOut.set(id, []);
    dagInDeg.set(id, 0);
  }

  const dfs = (start: string): void => {
    const stack: { readonly node: string; readonly neighbors: readonly string[]; idx: number }[] = [
      { node: start, neighbors: outAdj.get(start) ?? [], idx: 0 },
    ];
    state.set(start, 'active');
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.idx >= frame.neighbors.length) {
        state.set(frame.node, 'done');
        stack.pop();
        continue;
      }
      const v = frame.neighbors[frame.idx++]!;
      const st = state.get(v);
      if (st === 'active') continue;
      dagOut.get(frame.node)?.push(v);
      dagInDeg.set(v, (dagInDeg.get(v) ?? 0) + 1);
      if (st === 'unvisited') {
        state.set(v, 'active');
        stack.push({ node: v, neighbors: outAdj.get(v) ?? [], idx: 0 });
      }
    }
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
      if ((layerOf.get(v) ?? 0) < uLayer + 1) layerOf.set(v, uLayer + 1);
      const nextDeg = (remIn.get(v) ?? 0) - 1;
      remIn.set(v, nextDeg);
      if (nextDeg === 0) q.push(v);
    }
  }

  // Right-pull layer compaction: pull source/fan-out nodes toward their nearest child layer
  // (`minChildLayer - 1`) to minimize edge span and avoid long overhead dummy noodles.
  for (let pass = 0; pass < 2; pass++) {
    let movedAny = false;
    for (let qi = q.length - 1; qi >= 0; qi--) {
      const u = q[qi]!;
      const children = dagOut.get(u);
      if (children === undefined || children.length === 0) continue;
      let minChildLayer = Infinity;
      for (const v of children) {
        const vl = layerOf.get(v) ?? 0;
        if (vl < minChildLayer) minChildLayer = vl;
      }
      const curLayer = layerOf.get(u) ?? 0;
      const inDeg = dagInDeg.get(u) ?? 0;
      if (Number.isFinite(minChildLayer) && curLayer < minChildLayer - 1 && (inDeg === 0 || children.length > inDeg)) {
        layerOf.set(u, minChildLayer - 1);
        movedAny = true;
      }
    }
    if (!movedAny) break;
  }

  const forwardEdges: PrimaryEdge[] = [];
  const perimeterBackEdges: PrimaryEdge[] = [];
  const sameLayerEdges: PrimaryEdge[] = [];
  const backEdgeIds = new Set<string>();

  for (const e of edges) {
    if (e.from === e.to) continue;
    const lf = layerOf.get(e.from) ?? 0;
    const lt = layerOf.get(e.to) ?? 0;
    if (lf < lt) {
      forwardEdges.push(e);
    } else if (lf > lt) {
      const hasReverse = lf - lt === 1 && directedPairs.has(`${e.to}\0${e.from}`);
      if (!hasReverse) {
        perimeterBackEdges.push(e);
        backEdgeIds.add(e.pairId);
      }
    } else {
      sameLayerEdges.push(e);
    }
  }

  return { layerOf, forwardEdges, perimeterBackEdges, sameLayerEdges, backEdgeIds };
}

function medianOf(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

function alignLayersVertically(
  layers: readonly (readonly string[])[],
  stepEdges: readonly { readonly from: string; readonly to: string }[],
  layerOf: ReadonlyMap<string, number>,
  extents: ReadonlyMap<string, ExtentBox>,
  rowGapY: number,
  isDummy: (id: string) => boolean,
  busOwnerIds?: ReadonlySet<string>,
): Map<string, number> {
  const yOf = new Map<string, number>();
  const prevAdj = new Map<string, string[]>();
  const nextAdj = new Map<string, string[]>();
  for (const e of stepEdges) {
    const lf = layerOf.get(e.from);
    const lt = layerOf.get(e.to);
    if (lf === undefined || lt === undefined) continue;
    if (lt === lf + 1) {
      (nextAdj.get(e.from) ?? nextAdj.set(e.from, []).get(e.from)!).push(e.to);
      (prevAdj.get(e.to) ?? prevAdj.set(e.to, []).get(e.to)!).push(e.from);
    }
  }

  for (const layer of layers) {
    let totalH = 0;
    for (let i = 0; i < layer.length; i++) {
      const ext = extents.get(layer[i]!) ?? FALLBACK_EXTENT;
      totalH += ext.top + ext.bottom;
      if (i > 0) totalH += rowGapY;
    }
    let curY = -totalH / 2;
    for (const id of layer) {
      const ext = extents.get(id) ?? FALLBACK_EXTENT;
      const cy = curY + ext.top;
      yOf.set(id, cy);
      curY = cy + ext.bottom + rowGapY;
    }
  }

  for (let sweep = 0; sweep < 6; sweep++) {
    const forward = sweep % 2 === 0;
    const start = forward ? 1 : layers.length - 2;
    const end = forward ? layers.length : -1;
    const step = forward ? 1 : -1;

    for (let li = start; li !== end; li += step) {
      const layer = layers[li]!;
      if (layer.length === 0) continue;

      for (const id of layer) {
        const vals: number[] = [];
        const refs = forward ? prevAdj.get(id) : nextAdj.get(id);
        if (refs !== undefined) {
          for (const nb of refs) {
            const ny = yOf.get(nb);
            if (ny !== undefined) vals.push(ny);
          }
        }
        if (isDummy(id)) {
          const otherRefs = forward ? nextAdj.get(id) : prevAdj.get(id);
          if (otherRefs !== undefined) {
            for (const nb of otherRefs) {
              const ny = yOf.get(nb);
              if (ny !== undefined) vals.push(ny);
            }
          }
        }
        if (vals.length > 0) {
          if (!forward && busOwnerIds?.has(id)) {
            // Anchor bus owners near the top of their main child comb (ignoring a lone far-above outlier).
            vals.sort((a, b) => a - b);
            const anchorY = vals.length >= 3 && vals[1]! - vals[0]! > 180 ? vals[1]! : vals[0]!;
            yOf.set(id, anchorY - 28);
          } else {
            yOf.set(id, isDummy(id) ? vals.reduce((a, b) => a + b, 0) / vals.length : medianOf(vals));
          }
        }
      }

      const n = layer.length;
      const topDown = new Array<number>(n);
      const bottomUp = new Array<number>(n);

      let minTop = -Infinity;
      for (let i = 0; i < n; i++) {
        const id = layer[i]!;
        const ext = extents.get(id) ?? FALLBACK_EXTENT;
        let cy = yOf.get(id) ?? 0;
        if (cy - ext.top < minTop) cy = minTop + ext.top;
        topDown[i] = cy;
        minTop = cy + ext.bottom + rowGapY;
      }

      let maxBottom = Infinity;
      for (let i = n - 1; i >= 0; i--) {
        const id = layer[i]!;
        const ext = extents.get(id) ?? FALLBACK_EXTENT;
        let cy = yOf.get(id) ?? 0;
        if (cy + ext.bottom > maxBottom) cy = maxBottom - ext.bottom;
        bottomUp[i] = cy;
        maxBottom = cy - ext.top - rowGapY;
      }

      let minFinalTop = -Infinity;
      for (let i = 0; i < n; i++) {
        const id = layer[i]!;
        const ext = extents.get(id) ?? FALLBACK_EXTENT;
        let cy = (topDown[i]! + bottomUp[i]!) / 2;
        if (cy - ext.top < minFinalTop) cy = minFinalTop + ext.top;
        yOf.set(id, cy);
        minFinalTop = cy + ext.bottom + rowGapY;
      }
    }
  }

  return yOf;
}

/** Places one connected component via multi-phase Sugiyama layout and returns routed bend points. */
export function layoutComponentSugiyama(
  comp: readonly string[],
  edges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
  layerGapX: number,
  rowGapY: number,
  foldableIds?: ReadonlySet<string>,
  busOwnerIds?: ReadonlySet<string>,
): SugiyamaResult {
  const centers = new Map<string, Point>();
  const resultLayerOf = new Map<string, number>();
  const routedEdgePoints = new Map<string, Point[]>();
  if (comp.length === 0) {
    return { centers, layerOf: resultLayerOf, routedEdgePoints, backEdgeIds: new Set() };
  }
  if (comp.length === 1) {
    centers.set(comp[0]!, { x: 0, y: 0 });
    resultLayerOf.set(comp[0]!, 0);
    return { centers, layerOf: resultLayerOf, routedEdgePoints, backEdgeIds: new Set() };
  }

  const dummyPrefix = uniqueSyntheticPrefix(DUMMY_PREFIX, comp);
  const leafGridPrefix = uniqueSyntheticPrefix(LEAF_GRID_PREFIX, comp);
  const isDummy = (id: string): boolean => id.startsWith(dummyPrefix);
  const isLeafGrid = (id: string): boolean => id.startsWith(leafGridPrefix);

  const dag = breakCyclesAndAssignLayers(comp, edges);
  const folded = foldLargeLeafFanouts(
    comp,
    edges,
    dag.layerOf,
    dag.forwardEdges,
    extents,
    layerGapX,
    rowGapY,
    foldableIds,
    busOwnerIds,
    leafGridPrefix,
  );
  const sub = subdivideLongEdges(folded.layers, folded.layerOf, folded.forwardEdges, folded.extents, dummyPrefix);
  const orderedLayers = minimizeCrossings(sub.layers, sub.stepEdges, sub.layerOf, 16);

  const colX = new Array<number>(orderedLayers.length).fill(0);
  const colRightEdge = new Array<number>(orderedLayers.length).fill(0);
  const colMaxRight = new Array<number>(orderedLayers.length).fill(24);
  let prevRightEdge = 0;
  for (let li = 0; li < orderedLayers.length; li++) {
    let maxLeft = 16;
    let maxRight = 24;
    for (const id of orderedLayers[li]!) {
      const ext = sub.extentsWithDummies.get(id);
      if (ext !== undefined) {
        if (ext.left > maxLeft) maxLeft = ext.left;
        if (ext.right > maxRight) maxRight = ext.right;
      }
    }
    const cx = li === 0 ? maxLeft : prevRightEdge + layerGapX + maxLeft;
    colX[li] = cx;
    colMaxRight[li] = maxRight;
    prevRightEdge = cx + maxRight;
    colRightEdge[li] = prevRightEdge;
  }

  const hasIncomingStep = new Set<string>();
  const hasOutgoingStep = new Set<string>();
  for (const e of sub.stepEdges) {
    hasOutgoingStep.add(e.from);
    hasIncomingStep.add(e.to);
  }

  const yOf = alignLayersVertically(
    orderedLayers,
    sub.stepEdges,
    sub.layerOf,
    sub.extentsWithDummies,
    rowGapY,
    isDummy,
    busOwnerIds,
  );
  const allPositions = new Map<string, Point>();
  for (let li = 0; li < orderedLayers.length; li++) {
    const cx = colX[li] ?? 0;
    const rightEdge = colRightEdge[li] ?? cx;
    const maxR = colMaxRight[li] ?? 24;
    for (const id of orderedLayers[li]!) {
      const ext = sub.extentsWithDummies.get(id);
      let x = cx;
      // Right-align small source nodes that share a wide column with a giant contour/leaf grid.
      if (
        !isDummy(id) &&
        !isLeafGrid(id) &&
        maxR > 200 &&
        ext !== undefined &&
        ext.right < maxR - 120 &&
        hasOutgoingStep.has(id) &&
        !hasIncomingStep.has(id)
      ) {
        x = rightEdge - ext.right;
      }
      allPositions.set(id, { x, y: yOf.get(id) ?? 0 });
    }
  }

  const longPolylines = extractLongEdgePolylines(folded.forwardEdges, sub.dummyChainsByPairKey, allPositions);
  for (const [pairId, pts] of longPolylines) routedEdgePoints.set(pairId, pts);

  unpackLeafGrids(
    folded.grids,
    dag.forwardEdges,
    allPositions,
    sub.layerOf,
    extents,
    centers,
    resultLayerOf,
    routedEdgePoints,
  );

  for (const id of comp) {
    if (centers.has(id)) continue;
    const p = allPositions.get(id);
    if (p !== undefined) centers.set(id, p);
    resultLayerOf.set(id, sub.layerOf.get(id) ?? 0);
  }

  let minY = Infinity;
  let maxY = -Infinity;
  for (const [id, p] of centers) {
    const ext = extents.get(id) ?? FALLBACK_EXTENT;
    if (p.y - ext.top < minY) minY = p.y - ext.top;
    if (p.y + ext.bottom > maxY) maxY = p.y + ext.bottom;
  }
  for (const pts of routedEdgePoints.values()) {
    for (const pt of pts) {
      if (pt.y - 12 < minY) minY = pt.y - 12;
      if (pt.y + 12 > maxY) maxY = pt.y + 12;
    }
  }
  if (!Number.isFinite(minY)) {
    minY = -20;
    maxY = 20;
  }

  const realLayers = orderedLayers.map((layer) => layer.filter((id) => !isDummy(id) && !isLeafGrid(id)));
  const sameRoutes = routeSameLayerEdges(dag.sameLayerEdges, realLayers, resultLayerOf, centers, extents, isDummy);
  for (const [pairId, pts] of sameRoutes) routedEdgePoints.set(pairId, pts);

  const backRoutes = routeBackEdges(dag.perimeterBackEdges, centers, extents, { minY, maxY });
  for (const [pairId, pts] of backRoutes) routedEdgePoints.set(pairId, pts);

  return { centers, layerOf: resultLayerOf, routedEdgePoints, backEdgeIds: dag.backEdgeIds };
}
