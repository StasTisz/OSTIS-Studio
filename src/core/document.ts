import {
  NO_PARENT,
  copyInferredScType,
  type GwfDocumentMeta,
  type Point,
  type ScgBus,
  type ScgContour,
  type ScgDocument,
  type ScgElement,
  type ScgElementByKind,
  type ElementKind,
  type ScgNode,
  type ScgPair,
} from './model.ts';
import { isValidNodeScType, isValidPairScType, ScType, syncNodeLinkBit } from './types.ts';

export { NO_PARENT };
export { validateDocument, type ScgIssue } from './validateDocument.ts';

function assertFinitePoint(point: Point, label: string): void {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error(`${label} must have finite coordinates, got (${point.x}, ${point.y})`);
  }
}

function assertValidDot(dot: number, label: string): void {
  if (!Number.isFinite(dot) || dot < 0) {
    throw new Error(`${label} must be a finite number >= 0, got ${dot}`);
  }
}

/** Creates an empty `ScgDocument`, optionally seeded with source-format metadata. */
export function createDocument(init: { gwf?: Partial<GwfDocumentMeta> } = {}): ScgDocument {
  return {
    ...(init.gwf !== undefined
      ? {
          gwf: {
            version: init.gwf.version ?? '2.0',
            encoding: init.gwf.encoding ?? 'utf-8',
          },
        }
      : {}),
    elements: new Map(),
  };
}

/** Adds an element to the document and returns it. Throws when the id is already taken or reserved. */
export function addElement<T extends ScgElement>(doc: ScgDocument, element: T): T {
  if (element.id === NO_PARENT) throw new Error(`Element id "${NO_PARENT}" is reserved`);
  if (doc.elements.has(element.id)) throw new Error(`Duplicate element id "${element.id}"`);
  doc.elements.set(element.id, element);
  return element;
}

/**
 * Smallest decimal id not used by the document yet. Ids in files written by KBE are
 * pointer values, so they look random; ids created here are simply counted up from 1.
 */
export function nextId(doc: ScgDocument): string {
  let max = 0;
  for (const id of doc.elements.keys()) {
    const value = Number(id);
    if (Number.isSafeInteger(value) && value > max) max = value;
  }
  return String(max + 1);
}

/** Looks up an element by `id`, returning `undefined` when not present. */
export function getElement(doc: ScgDocument, id: string): ScgElement | undefined {
  return doc.elements.get(id);
}

/** Returns all elements of the requested `kind` in document insertion order. */
export function byKind<K extends ElementKind>(doc: ScgDocument, kind: K): ScgElementByKind[K][] {
  const result: ScgElementByKind[K][] = [];
  for (const element of doc.elements.values()) {
    if (element.kind === kind) result.push(element as ScgElementByKind[K]);
  }
  return result;
}

/** Objects lying directly in the given contour (or at the top level for NO_PARENT), in file order. */
export function childrenOf(doc: ScgDocument, parentId: string): ScgElement[] {
  const result: ScgElement[] = [];
  for (const element of doc.elements.values()) {
    if (element.parentId === parentId) result.push(element);
  }
  return result;
}

/** The bus attached to a node, if it has one (KBE allows a node at most one bus). */
export function busOfNode(doc: ScgDocument, nodeId: string): ScgBus | undefined {
  for (const bus of doc.elements.values()) {
    if (bus.kind === 'bus' && bus.ownerId === nodeId) return bus;
  }
  return undefined;
}

/** Initialization parameters for `buildNode` / `createNode`. */
export interface NewNodeInit {
  scType?: number;
  inferredScType?: number;
  visualAliasOfId?: string;
  systemIdtf?: string;
  mainIdtfs?: Readonly<Record<string, string>>;
  pos?: Point;
  parentId?: string;
  shapeColor?: number;
  content?: Partial<ScgContentInit>;
}

/** Content descriptor fields accepted inside `NewNodeInit.content`. */
export interface ScgContentInit {
  kind: ScgNode['content']['kind'];
  mimeType: string;
  fileName: string;
  visible: boolean;
  data: string;
}

function copyMainIdtfs(src?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (src === undefined) return out;
  for (const [lang, value] of Object.entries(src)) {
    if (lang === '__proto__' || value.length === 0) continue;
    out[lang] = value;
  }
  return out;
}

/**
 * Builds a node without adding it to the document (commands add elements on `execute`).
 * `id` defaults to `nextId(doc)`; nested objects are copied so callers may reuse their inits.
 */
export function buildNode(doc: ScgDocument, init: NewNodeInit, id?: string): ScgNode {
  const contentKind = init.content?.kind ?? 'empty';
  const rawScType = init.scType ?? ScType.ConstNode.value;
  if (!isValidNodeScType(rawScType)) {
    throw new Error(`Invalid node scType: 0x${rawScType.toString(16)}`);
  }
  const scType = contentKind !== 'empty' ? syncNodeLinkBit(rawScType, true, false) : rawScType;
  if (!isValidNodeScType(scType)) {
    throw new Error(`Invalid node scType: 0x${scType.toString(16)}`);
  }
  if (init.inferredScType !== undefined && !isValidNodeScType(init.inferredScType)) {
    throw new Error(`Invalid node inferredScType: 0x${init.inferredScType.toString(16)}`);
  }
  const pos = init.pos !== undefined ? { x: init.pos.x, y: init.pos.y } : { x: 0, y: 0 };
  assertFinitePoint(pos, 'Node position');
  return {
    kind: 'node',
    id: id ?? nextId(doc),
    systemIdtf: init.systemIdtf ?? '',
    mainIdtfs: copyMainIdtfs(init.mainIdtfs),
    parentId: init.parentId ?? NO_PARENT,
    shapeColor: init.shapeColor ?? 0,
    text: { font: 'Arial', fontSize: 12 },
    scType,
    ...copyInferredScType(init),
    ...(init.visualAliasOfId !== undefined ? { visualAliasOfId: init.visualAliasOfId } : {}),
    pos,
    content: {
      kind: contentKind,
      mimeType: init.content?.mimeType ?? '',
      fileName: init.content?.fileName ?? '',
      visible: init.content?.visible ?? true,
      data: init.content?.data ?? '',
    },
  };
}

/** Builds a node and adds it to the document in one step (see `buildNode`). */
export function createNode(doc: ScgDocument, init: NewNodeInit): ScgNode {
  return addElement(doc, buildNode(doc, init));
}

/** Initialization parameters for `buildPair` / `createPair`. */
export interface NewPairInit {
  scType?: number;
  beginId: string;
  endId: string;
  systemIdtf?: string;
  mainIdtfs?: Readonly<Record<string, string>>;
  parentId?: string;
  shapeColor?: number;
  beginDot?: number;
  endDot?: number;
  points?: Point[];
  extra?: Readonly<Record<string, string>>;
}

/** Builds a pair without adding it (see `buildNode`). */
export function buildPair(doc: ScgDocument, init: NewPairInit, id?: string): ScgPair {
  const scType = init.scType ?? ScType.ConstPermPosArc.value;
  if (!isValidPairScType(scType)) {
    throw new Error(`Invalid pair scType: 0x${scType.toString(16)}`);
  }
  const beginDot = init.beginDot ?? 0;
  const endDot = init.endDot ?? 0;
  assertValidDot(beginDot, 'Pair beginDot');
  assertValidDot(endDot, 'Pair endDot');
  const points =
    init.points !== undefined
      ? init.points.map((p) => {
          assertFinitePoint(p, 'Pair point');
          return { x: p.x, y: p.y };
        })
      : [];
  return {
    kind: 'pair',
    id: id ?? nextId(doc),
    systemIdtf: init.systemIdtf ?? '',
    mainIdtfs: copyMainIdtfs(init.mainIdtfs),
    parentId: init.parentId ?? NO_PARENT,
    shapeColor: init.shapeColor ?? 0,
    text: {},
    scType,
    beginId: init.beginId,
    endId: init.endId,
    beginDot,
    endDot,
    points,
    ...(init.extra !== undefined ? { extra: { ...init.extra } } : {}),
  };
}

/** Builds a pair and inserts it into `doc` in one step (see `buildPair`). */
export function createPair(doc: ScgDocument, init: NewPairInit): ScgPair {
  return addElement(doc, buildPair(doc, init));
}

/** Initialization parameters for `buildBus` / `createBus`. */
export interface NewBusInit {
  ownerId: string;
  /** At least two points: the first lies on the owner node, the last is the free end. */
  points: Point[];
  parentId?: string;
}

/** Builds a bus without adding it (see `buildNode`). */
export function buildBus(doc: ScgDocument, init: NewBusInit, id?: string): ScgBus {
  if (init.points.length < 2) throw new Error('A bus needs at least two points');
  const points = init.points.map((point) => {
    assertFinitePoint(point, 'Bus point');
    return { x: point.x, y: point.y };
  });
  return {
    kind: 'bus',
    id: id ?? nextId(doc),
    systemIdtf: '',
    mainIdtfs: {},
    parentId: init.parentId ?? NO_PARENT,
    shapeColor: 0,
    text: {},
    ownerId: init.ownerId,
    points,
  };
}

/** Builds a bus and inserts it into `doc` in one step (see `buildBus`). */
export function createBus(doc: ScgDocument, init: NewBusInit): ScgBus {
  return addElement(doc, buildBus(doc, init));
}

/** Initialization parameters for `buildContour` / `createContour`. */
export interface NewContourInit {
  /** At least three points. */
  points: Point[];
  systemIdtf?: string;
  mainIdtfs?: Readonly<Record<string, string>>;
  parentId?: string;
}

/** Builds a contour without adding it (see `buildNode`). */
export function buildContour(doc: ScgDocument, init: NewContourInit, id?: string): ScgContour {
  if (init.points.length < 3) throw new Error('A contour needs at least three points');
  const points = init.points.map((point) => {
    assertFinitePoint(point, 'Contour point');
    return { x: point.x, y: point.y };
  });
  return {
    kind: 'contour',
    id: id ?? nextId(doc),
    systemIdtf: init.systemIdtf ?? '',
    mainIdtfs: copyMainIdtfs(init.mainIdtfs),
    parentId: init.parentId ?? NO_PARENT,
    shapeColor: 0,
    text: {},
    points,
  };
}

/** Builds a contour and inserts it into `doc` in one step (see `buildContour`). */
export function createContour(doc: ScgDocument, init: NewContourInit): ScgContour {
  return addElement(doc, buildContour(doc, init));
}
