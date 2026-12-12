/*
 * Shared types of the SCg auto-layout engine (`src/rendering/layout/`).
 */

import type { Point, ScgContour, ScgDocument, ScgElement, ScgNode, ScgPair } from '../../core/model.ts';

/** Optional spacing parameters and pinned-element set for SCg auto-layout. */
export interface LayoutOptions {
  readonly layerGapX?: number;
  readonly rowGapY?: number;
  readonly componentGap?: number;
  readonly contourPadding?: number;
  /** Elements whose saved positions/shapes must remain intact; only newly added elements are laid out. */
  readonly pinnedIds?: ReadonlySet<string>;
}

/** Fully defaulted numeric spacing options used internally across layout passes. */
export interface ResolvedLayoutOptions {
  readonly layerGapX: number;
  readonly rowGapY: number;
  readonly componentGap: number;
  readonly contourPadding: number;
}

/** Default horizontal gap (scene px) between consecutive Sugiyama layers. */
export const DEFAULT_LAYER_GAP_X = 120;
/** Default vertical gap (scene px) between adjacent rows within a layer. */
export const DEFAULT_ROW_GAP_Y = 38;
/** Default spacing (scene px) between packed disconnected components. */
export const DEFAULT_COMPONENT_GAP = 72;
/** Default inner padding (scene px) between contour borders and enclosed elements. */
export const DEFAULT_CONTOUR_PADDING = 36;
/** Approximate horizontal width (scene px) per character for layout label extents. */
export const CHAR_WIDTH_PX = 7.2;
/** Cap (scene px) on estimated label width during layout extent reservations. */
export const MAX_LABEL_EXTENT_PX = 300;

/** Output of `layoutComponentSugiyama`: node centers, layer assignments, and routed edge bend points. */
export interface SugiyamaResult {
  readonly centers: Map<string, Point>;
  readonly layerOf: Map<string, number>;
  readonly routedEdgePoints: Map<string, Point[]>;
  readonly backEdgeIds: ReadonlySet<string>;
}

/** Mutable routed geometry of one pair (intermediate bends plus KBE endpoint dot offsets). */
export interface PairShape {
  points: Point[];
  beginDot: number;
  endDot: number;
}

/** Everything the layout computes, keyed by element id; `layoutScgDocument` copies it into the document. */
export interface LayoutSnapshot {
  readonly nodePositions: Map<string, Point>;
  readonly pairShapes: Map<string, PairShape>;
  readonly busPoints: Map<string, Point[]>;
  readonly contourPoints: Map<string, Point[]>;
}

/** Space an item needs around its anchor (anchored at the item's centre). */
export interface ExtentBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Axis-aligned rectangle in scene coordinates. */
export interface Box {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** A pair reduced to the primary items it connects inside one scope. */
export interface PrimaryEdge {
  readonly pairId: string;
  readonly from: string;
  readonly to: string;
}

/** An edge-attribute node whose only pair targets `pair` (it is drawn beside that pair). */
export interface EdgeSatellite {
  readonly node: ScgNode;
  readonly attrPair: ScgPair;
}

/** A language-tag node attached to a visible sc-link in the same scope. */
export interface LinkTag {
  readonly node: ScgNode;
  readonly pair: ScgPair;
}

/** Extracted edge-attribute and link-tag satellite maps for one contour scope. */
export interface Satellites {
  readonly edgeSatellitesByPair: Map<string, EdgeSatellite[]>;
  readonly linkTagsByLinkId: Map<string, LinkTag[]>;
  readonly satelliteNodeIds: Set<string>;
}

/** Reduced primary graph of one contour scope fed into component splitting and Sugiyama layering. */
export interface PrimaryGraph {
  readonly primaryIds: string[];
  readonly primaryEdges: PrimaryEdge[];
  readonly adjUndirected: Map<string, Set<string>>;
  readonly extents: Map<string, ExtentBox>;
}

/** One connected component after local placement, in coordinates local to the component. */
export interface LaidOutComponent {
  readonly itemIds: readonly string[];
  readonly allNodeIds: readonly string[];
  readonly pairIds: readonly string[];
  readonly busIds: readonly string[];
  readonly bbox: Box;
}

/**
 * Mutable working state shared by every layout phase. Phases only read the `doc`; all results
 * go into `positions`, `contourBoxes` is the running bounding box of each laid-out contour.
 */
export interface LayoutContext {
  readonly doc: ScgDocument;
  readonly options: ResolvedLayoutOptions;
  readonly positions: {
    readonly nodePositions: Map<string, Point>;
    readonly pairShapes: Map<string, PairShape>;
    readonly busPoints: Map<string, Point[]>;
    readonly contourPoints: Map<string, Point[]>;
  };
  readonly contourIds: ReadonlySet<string>;
  /** Contour an element effectively lies in (dangling parents and cycles resolved to `NO_PARENT`). */
  readonly effectiveParent: ReadonlyMap<string, string>;
  readonly directNodesByScope: ReadonlyMap<string, readonly ScgNode[]>;
  readonly directContoursByScope: ReadonlyMap<string, readonly ScgContour[]>;
  /** Every element (recursively) inside a scope, for subtree translation. */
  readonly descendantsByScope: ReadonlyMap<string, readonly string[]>;
  /** Scopes bottom-up (deepest first), ending with `NO_PARENT`. */
  readonly scopeOrder: readonly string[];
  readonly busOwner: ReadonlyMap<string, string>;
  readonly hasBus: ReadonlySet<string>;
  /** Pairs touching an element (bus ids resolved to their owner node). */
  readonly incidentPairs: ReadonlyMap<string, readonly ScgPair[]>;
  readonly contourBoxes: Map<string, Box>;
  /** Document insertion rank, for deterministic tie-breaking. */
  readonly orderRank: ReadonlyMap<string, number>;
  readonly origNodePos: ReadonlyMap<string, Point>;
  /** Document-aware label resolver (inherits `mainIdtfs` across aliases and scopes). */
  readonly resolveLabel: (el: ScgElement) => string;
}
