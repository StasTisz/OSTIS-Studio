import type { NodeTypeAlias, PairTypeAlias } from './types.ts';

export interface Point {
  x: number;
  y: number;
}

export type ElementKind = 'node' | 'pair' | 'bus' | 'contour';

/** Byte encodings KBE 2.0 can read and write. GWF files use both. */
export type ByteEncodingName = 'utf-8' | 'windows-1251';

/**
 * Label font and metrics exactly as GWF stores them. Every field is optional: files written
 * by different KBE versions carry different subsets, and a missing field means "renderer's
 * default".
 */
export interface ScgText {
  /** Left edge of the identifier's bounding box, in the owner's local coordinates. */
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  /** RGB colour of the label, 0xRRGGBB. */
  color?: number;
  angle?: number;
  font?: string;
  fontSize?: number;
}

interface ScgObjectBase {
  /** Unique within a document. "0" is reserved and means "no object". */
  id: string;
  /** Identifier text (may be empty, e.g. for an anonymous link). */
  idtf: string;
  /** Id of the contour that contains the object, or "0" at the top level. */
  parentId: string;
  /** RGB colour of the shape, 0xRRGGBB. */
  shapeColor: number;
  text: ScgText;
  /**
   * GWF attributes the model does not interpret, kept verbatim (keys of `<content>`
   * attributes are prefixed with `content/`) so that saving never drops them.
   */
  extra?: Record<string, string>;
}

export type ScgContentKind = 'empty' | 'string' | 'int' | 'real' | 'data';

/** Payload attached to a node (GWF `<content>`). */
export interface ScgContent {
  kind: ScgContentKind;
  mimeType: string;
  fileName: string;
  visible: boolean;
  /** Text payload (string/int/real) or base64 payload (data); empty for `empty`. */
  data: string;
}

export interface ScgNode extends ScgObjectBase {
  kind: 'node';
  type: NodeTypeAlias;
  /** Position in scene coordinates. */
  pos: Point;
  content: ScgContent;
  /** Identifier placement (GWF `idtf_pos`, a KBE enum value; 0 when the file has none). */
  idtfPos: number;
}

export interface ScgPair extends ScgObjectBase {
  kind: 'pair';
  type: PairTypeAlias;
  beginId: string;
  endId: string;
  /** Relative position [0..1] of the arrow start along the begin object's outline. */
  beginDot: number;
  endDot: number;
  /** Intermediate polyline points in scene coordinates, without the two end points. */
  points: Point[];
}

export interface ScgBus extends ScgObjectBase {
  kind: 'bus';
  /** Id of the node the bus belongs to. */
  ownerId: string;
  /** Full polyline in scene coordinates; the first point lies on the owner node. */
  points: Point[];
}

export interface ScgContour extends ScgObjectBase {
  kind: 'contour';
  /** Closed polygon in scene coordinates (the last point is not a repeat of the first). */
  points: Point[];
}

export type ScgElement = ScgNode | ScgPair | ScgBus | ScgContour;

export interface ScgElementByKind {
  node: ScgNode;
  pair: ScgPair;
  bus: ScgBus;
  contour: ScgContour;
}

/**
 * An SCg fragment. All coordinates of all elements are scene coordinates: containment in a
 * contour is expressed only through `parentId`, never through coordinate nesting.
 */
export interface ScgDocument {
  /** GWF dialect label. "2.0" is written by current KBE builds, "1.6" by older ones. */
  version: GwfVersion;
  /** Encoding the document was read from; the default when it is saved back. */
  encoding: ByteEncodingName;
  /** All elements by id, in file order. The file order carries no meaning for KBE. */
  elements: Map<string, ScgElement>;
}

export type GwfVersion = '1.6' | '2.0';
