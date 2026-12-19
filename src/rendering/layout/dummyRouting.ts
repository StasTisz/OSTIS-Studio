/*
 * Dummy-vertex subdivision for long forward edges, polyline extraction with collinearity pruning,
 * perimeter corridor routing for back-edges, and side-arc routing for same-layer edges.
 */

import type { Point } from '../../core/model.ts';
import type { StepEdge } from './crossing.ts';
import type { ExtentBox, PrimaryEdge } from './types.ts';

/** Synthetic ID prefix assigned to intermediate dummy routing nodes. */
export const DUMMY_PREFIX = '__layout_dummy_';
/** Compact bounding extent reserved for each dummy routing node during layer placement. */
export const DUMMY_EXTENT: ExtentBox = { left: 4, right: 4, top: 10, bottom: 10 };

/** True when `id` denotes a synthetic dummy routing vertex. */
export function isDummyId(id: string): boolean {
  return id.startsWith(DUMMY_PREFIX);
}

/** Result of subdividing multi-layer forward edges into unit-span dummy node chains. */
export interface DummySubdivision {
  readonly layers: string[][];
  readonly layerOf: Map<string, number>;
  readonly stepEdges: StepEdge[];
  readonly dummyChainsByPairKey: Map<string, readonly string[]>;
  readonly extentsWithDummies: Map<string, ExtentBox>;
}

/**
 * Splits long forward edges (`layer[to] - layer[from] > 1`) into intermediate dummy nodes so
 * crossing minimization and Y-alignment reserve clean obstacle-free corridors across intermediate layers.
 */
export function subdivideLongEdges(
  realLayers: readonly (readonly string[])[],
  realLayerOf: ReadonlyMap<string, number>,
  forwardEdges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
  dummyPrefix = DUMMY_PREFIX,
): DummySubdivision {
  const layers = realLayers.map((layer) => [...layer]);
  const layerOf = new Map<string, number>(realLayerOf);
  const extentsWithDummies = new Map<string, ExtentBox>(extents);
  const dummyChainsByPairKey = new Map<string, readonly string[]>();
  const stepEdges: StepEdge[] = [];
  const seenKeys = new Set<string>();
  let chainSeq = 0;

  for (const edge of forwardEdges) {
    const key = `${edge.from}\0${edge.to}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const fromLayer = layerOf.get(edge.from);
    const toLayer = layerOf.get(edge.to);
    if (fromLayer === undefined || toLayer === undefined || toLayer <= fromLayer) continue;

    if (toLayer - fromLayer === 1) {
      stepEdges.push({ from: edge.from, to: edge.to });
      continue;
    }

    const chainId = chainSeq++;
    const dummyChain: string[] = [];
    let prev = edge.from;
    for (let l = fromLayer + 1; l < toLayer; l++) {
      const dummyId = `${dummyPrefix}${chainId}_l${l}`;
      layers[l]!.push(dummyId);
      layerOf.set(dummyId, l);
      extentsWithDummies.set(dummyId, DUMMY_EXTENT);
      dummyChain.push(dummyId);
      stepEdges.push({ from: prev, to: dummyId });
      prev = dummyId;
    }
    stepEdges.push({ from: prev, to: edge.to });
    dummyChainsByPairKey.set(key, dummyChain);
  }

  return { layers, layerOf, stepEdges, dummyChainsByPairKey, extentsWithDummies };
}

function pointToSegmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const cross = Math.abs((p.y - a.y) * dx - (p.x - a.x) * dy);
  return cross / Math.sqrt(lenSq);
}

/** Removes redundant interior bend points that lie nearly collinearly between their neighbors. */
export function simplifyBendPoints(start: Point, rawBends: readonly Point[], end: Point, collinearEps = 2.0): Point[] {
  const current = rawBends.map((p) => ({ x: p.x, y: p.y }));
  let changed = true;
  while (changed && current.length > 0) {
    changed = false;
    for (let i = current.length - 1; i >= 0; i--) {
      const prev = i === 0 ? start : current[i - 1]!;
      const next = i === current.length - 1 ? end : current[i + 1]!;
      if (pointToSegmentDistance(current[i]!, prev, next) < collinearEps) {
        current.splice(i, 1);
        changed = true;
      }
    }
  }
  return current;
}

/** Converts placed dummy-vertex chains back into minimal interior polyline points per long pair. */
export function extractLongEdgePolylines(
  forwardEdges: readonly PrimaryEdge[],
  dummyChainsByPairKey: ReadonlyMap<string, readonly string[]>,
  allPositions: ReadonlyMap<string, Point>,
): Map<string, Point[]> {
  const routed = new Map<string, Point[]>();
  for (const edge of forwardEdges) {
    const chain = dummyChainsByPairKey.get(`${edge.from}\0${edge.to}`);
    if (chain === undefined || chain.length === 0) continue;
    const start = allPositions.get(edge.from);
    const end = allPositions.get(edge.to);
    if (start === undefined || end === undefined) continue;
    const rawBends: Point[] = [];
    for (const dummyId of chain) {
      const pos = allPositions.get(dummyId);
      if (pos !== undefined) rawBends.push({ x: pos.x, y: pos.y });
    }
    if (rawBends.length > 0) {
      routed.set(edge.pairId, simplifyBendPoints(start, rawBends, end));
    }
  }
  return routed;
}

/**
 * Checks whether a vertical segment at `anchor.x` between `anchor.y` and `corridorY` would cross
 * another node in the same column, returning a small horizontal escape offset toward the gap.
 */
function verticalLegOffset(
  anchorId: string,
  anchorPos: Point,
  corridorY: number,
  allItems: readonly string[],
  centers: ReadonlyMap<string, Point>,
  extents: ReadonlyMap<string, ExtentBox>,
): number {
  const minY = Math.min(anchorPos.y, corridorY);
  const maxY = Math.max(anchorPos.y, corridorY);
  const anchorExt = extents.get(anchorId);
  let hasBlocker = false;
  for (const otherId of allItems) {
    if (otherId === anchorId) continue;
    const op = centers.get(otherId);
    if (op === undefined) continue;
    const oExt = extents.get(otherId);
    const oLeft = op.x - (oExt?.left ?? 16);
    const oRight = op.x + (oExt?.right ?? 20);
    if (anchorPos.x < oLeft - 4 || anchorPos.x > oRight + 4) continue;
    if (op.y > minY + 4 && op.y < maxY - 4) {
      hasBlocker = true;
      break;
    }
  }
  if (!hasBlocker) return 0;
  return -(anchorExt?.left ?? 16) - 14;
}

/**
 * Routes backward edges (`layer[from] > layer[to]`) around the top or bottom perimeter of the
 * component using nested non-crossing horizontal corridors.
 */
export function routeBackEdges(
  backEdges: readonly PrimaryEdge[],
  centers: ReadonlyMap<string, Point>,
  extents: ReadonlyMap<string, ExtentBox>,
  compBounds: { readonly minY: number; readonly maxY: number },
): Map<string, Point[]> {
  const routed = new Map<string, Point[]>();
  if (backEdges.length === 0) return routed;

  const midY = (compBounds.minY + compBounds.maxY) / 2;
  const allItems = [...centers.keys()];
  const topGroup: { edge: PrimaryEdge; span: number; fromPos: Point; toPos: Point }[] = [];
  const bottomGroup: { edge: PrimaryEdge; span: number; fromPos: Point; toPos: Point }[] = [];

  for (const edge of backEdges) {
    const fromPos = centers.get(edge.from);
    const toPos = centers.get(edge.to);
    if (fromPos === undefined || toPos === undefined) continue;
    const item = { edge, span: Math.abs(fromPos.x - toPos.x), fromPos, toPos };
    if ((fromPos.y + toPos.y) / 2 <= midY) topGroup.push(item);
    else bottomGroup.push(item);
  }

  const bySpanAsc = (a: { span: number; edge: PrimaryEdge }, b: { span: number; edge: PrimaryEdge }): number =>
    a.span !== b.span ? a.span - b.span : a.edge.pairId < b.edge.pairId ? -1 : 1;

  topGroup.sort(bySpanAsc);
  bottomGroup.sort(bySpanAsc);

  for (let i = 0; i < topGroup.length; i++) {
    const { edge, fromPos, toPos } = topGroup[i]!;
    const corridorY = compBounds.minY - 34 - i * 22;
    const fromDx = verticalLegOffset(edge.from, fromPos, corridorY, allItems, centers, extents);
    const toDx = verticalLegOffset(edge.to, toPos, corridorY, allItems, centers, extents);
    routed.set(edge.pairId, [
      { x: fromPos.x + fromDx, y: corridorY },
      { x: toPos.x + toDx, y: corridorY },
    ]);
  }

  for (let i = 0; i < bottomGroup.length; i++) {
    const { edge, fromPos, toPos } = bottomGroup[i]!;
    const corridorY = compBounds.maxY + 34 + i * 22;
    const fromDx = verticalLegOffset(edge.from, fromPos, corridorY, allItems, centers, extents);
    const toDx = verticalLegOffset(edge.to, toPos, corridorY, allItems, centers, extents);
    routed.set(edge.pairId, [
      { x: fromPos.x + fromDx, y: corridorY },
      { x: toPos.x + toDx, y: corridorY },
    ]);
  }

  return routed;
}

/**
 * Routes non-self-loop edges connecting two nodes separated vertically in the same column around
 * any intermediate nodes on the right side of that column.
 */
export function routeSameLayerEdges(
  sameLayerEdges: readonly PrimaryEdge[],
  layers: readonly (readonly string[])[],
  layerOf: ReadonlyMap<string, number>,
  centers: ReadonlyMap<string, Point>,
  extents: ReadonlyMap<string, ExtentBox>,
  isDummy: (id: string) => boolean = isDummyId,
): Map<string, Point[]> {
  const routed = new Map<string, Point[]>();
  if (sameLayerEdges.length === 0) return routed;

  const colMaxRight = new Map<number, number>();
  for (let li = 0; li < layers.length; li++) {
    let maxR = -Infinity;
    for (const id of layers[li]!) {
      const p = centers.get(id);
      if (p === undefined) continue;
      const right = p.x + (extents.get(id)?.right ?? 24);
      if (right > maxR) maxR = right;
    }
    colMaxRight.set(li, maxR);
  }

  const slotPerCol = new Map<number, number>();
  for (const edge of sameLayerEdges) {
    if (edge.from === edge.to) continue;
    const lf = layerOf.get(edge.from);
    const lt = layerOf.get(edge.to);
    if (lf === undefined || lf !== lt) continue;
    const p1 = centers.get(edge.from);
    const p2 = centers.get(edge.to);
    if (p1 === undefined || p2 === undefined) continue;

    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const hasIntermediate = layers[lf]!.some((id) => {
      if (id === edge.from || id === edge.to || isDummy(id)) return false;
      const py = centers.get(id)?.y;
      return py !== undefined && py > minY + 6 && py < maxY - 6;
    });
    if (!hasIntermediate) continue;

    const slot = slotPerCol.get(lf) ?? 0;
    slotPerCol.set(lf, slot + 1);
    const arcX = (colMaxRight.get(lf) ?? Math.max(p1.x, p2.x) + 24) + 22 + slot * 16;
    routed.set(edge.pairId, [{ x: arcX, y: (p1.y + p2.y) / 2 }]);
  }

  return routed;
}
