import {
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

/** `parentId` value of objects that are not inside a contour. */
export const NO_PARENT = '0';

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
    if (value.length > 0) out[lang] = value;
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
  const scType = contentKind !== 'empty' ? syncNodeLinkBit(rawScType, true, false) : rawScType;
  if (!isValidNodeScType(scType)) {
    throw new Error(`Invalid node scType: 0x${scType.toString(16)}`);
  }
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
    pos: init.pos !== undefined ? { x: init.pos.x, y: init.pos.y } : { x: 0, y: 0 },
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
    beginDot: init.beginDot ?? 0,
    endDot: init.endDot ?? 0,
    points: init.points !== undefined ? init.points.map((p) => ({ x: p.x, y: p.y })) : [],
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
  return {
    kind: 'bus',
    id: id ?? nextId(doc),
    systemIdtf: '',
    mainIdtfs: {},
    parentId: init.parentId ?? NO_PARENT,
    shapeColor: 0,
    text: {},
    ownerId: init.ownerId,
    points: init.points.map((point) => ({ ...point })),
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
  return {
    kind: 'contour',
    id: id ?? nextId(doc),
    systemIdtf: init.systemIdtf ?? '',
    mainIdtfs: copyMainIdtfs(init.mainIdtfs),
    parentId: init.parentId ?? NO_PARENT,
    shapeColor: 0,
    text: {},
    points: init.points.map((point) => ({ ...point })),
  };
}

/** Builds a contour and inserts it into `doc` in one step (see `buildContour`). */
export function createContour(doc: ScgDocument, init: NewContourInit): ScgContour {
  return addElement(doc, buildContour(doc, init));
}

/** Structural or referential integrity problem reported by `validateDocument`. */
export interface ScgIssue {
  /** Id of the broken element, or null for a document-level problem. */
  elementId: string | null;
  message: string;
}

/**
 * Checks that every reference resolves and every shape is well formed. The GWF reader
 * accepts structurally valid files with broken references (KBE does the same and reports
 * them after loading), so callers run this to learn what is wrong with such a document.
 */
export function validateDocument(doc: ScgDocument): ScgIssue[] {
  const issues: ScgIssue[] = [];
  const issue = (elementId: string, message: string): void => {
    issues.push({ elementId, message });
  };
  const busOwners = new Map<string, string>();

  for (const element of doc.elements.values()) {
    if (element.parentId !== NO_PARENT) {
      const parent = doc.elements.get(element.parentId);
      if (parent === undefined) issue(element.id, `parent "${element.parentId}" does not exist`);
      else if (parent.kind !== 'contour') issue(element.id, `parent "${parent.id}" is a ${parent.kind}, not a contour`);
      else if (parent.id === element.id) issue(element.id, 'contains itself');
    }

    switch (element.kind) {
      case 'node':
        break;
      case 'pair': {
        for (const [role, targetId] of [
          ['begin', element.beginId],
          ['end', element.endId],
        ] as const) {
          if (!doc.elements.has(targetId)) issue(element.id, `${role} object "${targetId}" does not exist`);
        }
        break;
      }
      case 'bus': {
        const owner = doc.elements.get(element.ownerId);
        if (owner === undefined) issue(element.id, `owner node "${element.ownerId}" does not exist`);
        else if (owner.kind !== 'node') issue(element.id, `owner "${owner.id}" is a ${owner.kind}, not a node`);
        const otherBus = busOwners.get(element.ownerId);
        if (otherBus !== undefined) issue(element.id, `owner node "${element.ownerId}" already has bus "${otherBus}"`);
        busOwners.set(element.ownerId, element.id);
        if (element.points.length < 2) issue(element.id, 'has fewer than two points');
        break;
      }
      case 'contour':
        if (element.points.length < 3) issue(element.id, 'has fewer than three points');
        break;
    }
  }
  return issues;
}
