/*
 * Multi-column block folding for large homogeneous leaf fan-outs (> 6 leaves under one parent),
 * plus unpacking into real centers and clean horizontal gutter routes for outer sub-columns.
 */

import type { Point } from '../../core/model.ts';
import type { ExtentBox, PrimaryEdge } from './types.ts';

/** Minimum leaf fan-out count under a regular parent before folding into a multi-column grid. */
export const LEAF_FANOUT_THRESHOLD = 6;
/** Higher leaf fan-out threshold for bus owners so bus trunks stay readable before grid folding. */
export const BUS_LEAF_FANOUT_THRESHOLD = 32;
/** Maximum number of sub-columns created inside a folded leaf grid block. */
export const LEAF_MAX_COLS = 6;
/** Synthetic ID prefix assigned to folded leaf-grid macro nodes. */
export const LEAF_GRID_PREFIX = '__leaf_grid_';

const FALLBACK_EXTENT: ExtentBox = { left: 16, right: 20, top: 20, bottom: 16 };

/** Geometry specification of one folded multi-column leaf grid block. */
export interface LeafGridSpec {
  readonly gridId: string;
  readonly parentId: string;
  readonly leaves: readonly string[];
  readonly cols: number;
  readonly rows: number;
  readonly colRelX: readonly number[];
  readonly rowRelY: readonly number[];
  readonly rowTop: readonly number[];
  readonly subRowGapY: number;
  readonly totalW: number;
  readonly totalH: number;
  readonly extent: ExtentBox;
}

/** Layered graph transformed by replacing large leaf fan-outs with `LeafGridSpec` macro nodes. */
export interface LeafFoldResult {
  readonly layers: string[][];
  readonly layerOf: Map<string, number>;
  readonly forwardEdges: PrimaryEdge[];
  readonly extents: Map<string, ExtentBox>;
  readonly grids: readonly LeafGridSpec[];
}

/** True when `id` denotes a synthetic folded leaf-grid macro vertex. */
export function isLeafGridId(id: string): boolean {
  return id.startsWith(LEAF_GRID_PREFIX);
}

function buildLeafGridSpec(
  parentId: string,
  leaves: readonly string[],
  extents: ReadonlyMap<string, ExtentBox>,
  layerGapX: number,
  rowGapY: number,
  leafGridPrefix = LEAF_GRID_PREFIX,
): LeafGridSpec {
  const cols = Math.min(LEAF_MAX_COLS, Math.ceil(leaves.length / LEAF_FANOUT_THRESHOLD));
  const rows = Math.ceil(leaves.length / cols);
  const subColGapX = Math.max(36, Math.round(layerGapX * 0.45));
  const subRowGapY = Math.max(rowGapY, 34);

  const subLeft = new Array<number>(cols).fill(16);
  const subRight = new Array<number>(cols).fill(24);
  const rowTop = new Array<number>(rows).fill(20);
  const rowBottom = new Array<number>(rows).fill(16);

  for (let i = 0; i < leaves.length; i++) {
    const col = Math.floor(i / rows);
    const row = i % rows;
    const ext = extents.get(leaves[i]!) ?? FALLBACK_EXTENT;
    if (ext.left > subLeft[col]!) subLeft[col] = ext.left;
    if (ext.right > subRight[col]!) subRight[col] = ext.right;
    if (ext.top > rowTop[row]!) rowTop[row] = ext.top;
    if (ext.bottom > rowBottom[row]!) rowBottom[row] = ext.bottom;
  }

  const colRelX = new Array<number>(cols).fill(0);
  let curX = 0;
  for (let c = 0; c < cols; c++) {
    const cx = c === 0 ? subLeft[c]! : curX + subColGapX + subLeft[c]!;
    colRelX[c] = cx;
    curX = cx + subRight[c]!;
  }
  const totalW = curX;

  const rowRelY = new Array<number>(rows).fill(0);
  let curY = 0;
  for (let r = 0; r < rows; r++) {
    const cy = r === 0 ? rowTop[r]! : curY + subRowGapY + rowTop[r]!;
    rowRelY[r] = cy;
    curY = cy + rowBottom[r]!;
  }
  const totalH = curY;

  return {
    gridId: `${leafGridPrefix}${parentId}`,
    parentId,
    leaves,
    cols,
    rows,
    colRelX,
    rowRelY,
    rowTop,
    subRowGapY,
    totalW,
    totalH,
    extent: { left: totalW / 2, right: totalW / 2, top: totalH / 2, bottom: totalH / 2 },
  };
}

/**
 * Replaces fan-outs of more than 6 homogeneous pure leaves under one parent with compact
 * multi-column grid super-items so Sugiyama places them cleanly as one block.
 */
export function foldLargeLeafFanouts(
  comp: readonly string[],
  edges: readonly PrimaryEdge[],
  dagLayerOf: ReadonlyMap<string, number>,
  dagForwardEdges: readonly PrimaryEdge[],
  extents: ReadonlyMap<string, ExtentBox>,
  layerGapX: number,
  rowGapY: number,
  foldableIds?: ReadonlySet<string>,
  busOwnerIds?: ReadonlySet<string>,
  leafGridPrefix = LEAF_GRID_PREFIX,
): LeafFoldResult {
  let maxLayer = 0;
  for (const l of dagLayerOf.values()) {
    if (l > maxLayer) maxLayer = l;
  }

  const nonFoldable = new Set<string>();
  const parentsOf = new Map<string, Set<string>>();
  for (const id of comp) {
    if (foldableIds !== undefined && !foldableIds.has(id)) nonFoldable.add(id);
    parentsOf.set(id, new Set());
  }
  for (const e of edges) {
    if (e.from === e.to) {
      nonFoldable.add(e.from);
      continue;
    }
    const lf = dagLayerOf.get(e.from) ?? 0;
    const lt = dagLayerOf.get(e.to) ?? 0;
    if (lf < lt) {
      nonFoldable.add(e.from);
      if (lt !== lf + 1) nonFoldable.add(e.to);
      parentsOf.get(e.to)?.add(e.from);
    } else {
      nonFoldable.add(e.from);
      nonFoldable.add(e.to);
    }
  }

  const pureLeavesByParent = new Map<string, string[]>();
  for (const id of comp) {
    if (nonFoldable.has(id)) continue;
    const parents = parentsOf.get(id);
    if (parents === undefined || parents.size !== 1) continue;
    const parentId = parents.values().next().value!;
    let list = pureLeavesByParent.get(parentId);
    if (list === undefined) {
      list = [];
      pureLeavesByParent.set(parentId, list);
    }
    list.push(id);
  }

  const grids: LeafGridSpec[] = [];
  const leafToGrid = new Map<string, LeafGridSpec>();
  for (const [parentId, leaves] of pureLeavesByParent) {
    const threshold = busOwnerIds?.has(parentId) ? BUS_LEAF_FANOUT_THRESHOLD : LEAF_FANOUT_THRESHOLD;
    if (leaves.length <= threshold) continue;
    const spec = buildLeafGridSpec(parentId, leaves, extents, layerGapX, rowGapY, leafGridPrefix);
    grids.push(spec);
    for (const leafId of leaves) leafToGrid.set(leafId, spec);
  }

  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  const layerOf = new Map<string, number>();
  const nextExtents = new Map<string, ExtentBox>(extents);
  const insertedGrids = new Set<string>();

  for (const id of comp) {
    const l = dagLayerOf.get(id) ?? 0;
    const grid = leafToGrid.get(id);
    if (grid === undefined) {
      layers[l]!.push(id);
      layerOf.set(id, l);
    } else if (!insertedGrids.has(grid.gridId)) {
      insertedGrids.add(grid.gridId);
      layers[l]!.push(grid.gridId);
      layerOf.set(grid.gridId, l);
      nextExtents.set(grid.gridId, grid.extent);
    }
  }

  const forwardEdges: PrimaryEdge[] = [];
  const syntheticSeen = new Set<string>();
  for (const e of dagForwardEdges) {
    const grid = leafToGrid.get(e.to);
    if (grid !== undefined && e.from === grid.parentId) {
      if (!syntheticSeen.has(grid.gridId)) {
        syntheticSeen.add(grid.gridId);
        forwardEdges.push({ pairId: `__syn_${grid.gridId}`, from: grid.parentId, to: grid.gridId });
      }
    } else {
      forwardEdges.push(e);
    }
  }

  return { layers, layerOf, forwardEdges, extents: nextExtents, grids };
}

/**
 * Unpacks virtual leaf grids into real node positions and emits horizontal gutter bends for
 * edges targeting sub-columns >= 1 so arcs never pass through column 0 nodes.
 */
export function unpackLeafGrids(
  grids: readonly LeafGridSpec[],
  dagForwardEdges: readonly PrimaryEdge[],
  allPositions: ReadonlyMap<string, Point>,
  subLayerOf: ReadonlyMap<string, number>,
  extents: ReadonlyMap<string, ExtentBox>,
  centers: Map<string, Point>,
  resultLayerOf: Map<string, number>,
  routedEdgePoints: Map<string, Point[]>,
): void {
  const leafSlotById = new Map<string, { readonly spec: LeafGridSpec; readonly row: number; readonly col: number }>();
  for (const spec of grids) {
    const gPos = allPositions.get(spec.gridId);
    const gLayer = subLayerOf.get(spec.gridId) ?? 1;
    if (gPos === undefined) continue;
    const originX = gPos.x - spec.totalW / 2;
    const originY = gPos.y - spec.totalH / 2;
    for (let i = 0; i < spec.leaves.length; i++) {
      const leafId = spec.leaves[i]!;
      const col = Math.floor(i / spec.rows);
      const row = i % spec.rows;
      centers.set(leafId, { x: originX + spec.colRelX[col]!, y: originY + spec.rowRelY[row]! });
      resultLayerOf.set(leafId, gLayer);
      leafSlotById.set(leafId, { spec, row, col });
    }
  }

  for (const e of dagForwardEdges) {
    const slot = leafSlotById.get(e.to);
    if (slot === undefined || slot.col === 0) continue;
    const gPos = allPositions.get(slot.spec.gridId);
    const leafPos = centers.get(e.to);
    if (gPos === undefined || leafPos === undefined) continue;
    const ext = extents.get(e.to) ?? FALLBACK_EXTENT;
    const rowTopY = leafPos.y - slot.spec.rowTop[slot.row]!;
    const gutterY = rowTopY - Math.max(8, Math.round(slot.spec.subRowGapY * 0.35)) - (slot.col - 1) * 3;
    const gridLeftX = gPos.x - slot.spec.totalW / 2;
    routedEdgePoints.set(e.pairId, [
      { x: gridLeftX - 16, y: gutterY },
      { x: leafPos.x - ext.left - 8, y: gutterY },
    ]);
  }
}
