/*
 * Atomic editing commands and cascade-delete builder for `ScgDocument`, built on top
 * of `ScgCommand` / `CompositeCommand` / `cloneElement` in `history.ts`.
 */

import { NO_PARENT, addElement } from './document.ts';
import { CompositeCommand, cloneElement, type ScgCommand } from './history.ts';
import {
  GWF_LEGACY_TYPE_KEY,
  isValidSystemIdtf,
  type ElementKind,
  type Point,
  type ScgContent,
  type ScgDocument,
  type ScgElement,
  type ScgNode,
  type ScgPair,
} from './model.ts';
import { isValidNodeScType, isValidPairScType, syncNodeLinkBit } from './types.ts';

// Element factories live in `document.ts`; they are re-exported here because every editing
// flow builds an element and immediately wraps it in an `AddElementCommand`.
export { buildBus, buildContour, buildNode, buildPair } from './document.ts';

/* ----------------------------------------------------------- helpers */

function requireElement(doc: ScgDocument, id: string): ScgElement {
  const element = doc.elements.get(id);
  if (element === undefined) throw new Error(`Element "${id}" does not exist`);
  return element;
}

function requireNode(doc: ScgDocument, id: string): ScgNode {
  const element = requireElement(doc, id);
  if (element.kind !== 'node') throw new Error(`Element "${id}" is a ${element.kind}, not a node`);
  return element;
}

function requirePair(doc: ScgDocument, id: string): ScgPair {
  const element = requireElement(doc, id);
  if (element.kind !== 'pair') throw new Error(`Element "${id}" is a ${element.kind}, not a pair`);
  return element;
}

function shiftElement(element: ScgElement, dx: number, dy: number): void {
  if (element.kind === 'node') {
    element.pos.x += dx;
    element.pos.y += dy;
    return;
  }
  for (const point of element.points) {
    point.x += dx;
    point.y += dy;
  }
}

/* ----------------------------------------------------- atomic commands */

export class AddElementCommand implements ScgCommand {
  readonly label: string;
  private readonly snapshot: ScgElement;

  constructor(element: ScgElement, label = `Add ${element.kind}`) {
    this.label = label;
    this.snapshot = cloneElement(element);
  }

  execute(doc: ScgDocument): void {
    addElement(doc, cloneElement(this.snapshot));
  }

  undo(doc: ScgDocument): void {
    if (!doc.elements.delete(this.snapshot.id)) {
      throw new Error(`Element "${this.snapshot.id}" does not exist`);
    }
  }
}

export class RemoveElementCommand implements ScgCommand {
  readonly label: string;
  private readonly id: string;
  private removed: ScgElement | undefined;

  constructor(id: string, label = 'Delete element') {
    this.label = label;
    this.id = id;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    this.removed = cloneElement(element);
    doc.elements.delete(this.id);
  }

  undo(doc: ScgDocument): void {
    if (this.removed === undefined) {
      throw new Error(`RemoveElementCommand for "${this.id}" cannot undo before execute`);
    }
    addElement(doc, cloneElement(this.removed));
  }
}

export class MoveElementCommand implements ScgCommand {
  readonly label = 'Move element';
  readonly id: string;
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;

  constructor(id: string, dx: number, dy: number, mergeKey?: string) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`Move delta must be finite, got (${dx}, ${dy})`);
    }
    this.id = id;
    this.dx = dx;
    this.dy = dy;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    shiftElement(requireElement(doc, this.id), this.dx, this.dy);
  }

  undo(doc: ScgDocument): void {
    shiftElement(requireElement(doc, this.id), -this.dx, -this.dy);
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveElementCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      return new MoveElementCommand(this.id, this.dx + next.dx, this.dy + next.dy, this.mergeKey);
    }
    return null;
  }
}

export class MoveElementsCommand implements ScgCommand {
  readonly label = 'Move elements';
  readonly ids: readonly string[];
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;

  constructor(ids: readonly string[], dx: number, dy: number, mergeKey?: string) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`Move delta must be finite, got (${dx}, ${dy})`);
    }
    this.ids = [...new Set(ids)];
    this.dx = dx;
    this.dy = dy;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const targets = this.ids.map((id) => requireElement(doc, id));
    for (const el of targets) shiftElement(el, this.dx, this.dy);
  }

  undo(doc: ScgDocument): void {
    const targets = this.ids.map((id) => requireElement(doc, id));
    for (const el of targets) shiftElement(el, -this.dx, -this.dy);
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveElementsCommand &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey &&
      next.ids.length === this.ids.length &&
      next.ids.every((id, i) => id === this.ids[i])
    ) {
      return new MoveElementsCommand(this.ids, this.dx + next.dx, this.dy + next.dy, this.mergeKey);
    }
    return null;
  }
}

export class MoveVertexCommand implements ScgCommand {
  readonly label = 'Move vertex';
  readonly id: string;
  readonly pointIndex: number;
  readonly dx: number;
  readonly dy: number;
  readonly mergeKey?: string;

  constructor(id: string, pointIndex: number, dx: number, dy: number, mergeKey?: string) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      throw new Error(`Move delta must be finite, got (${dx}, ${dy})`);
    }
    this.id = id;
    this.pointIndex = pointIndex;
    this.dx = dx;
    this.dy = dy;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  private shiftVertex(doc: ScgDocument, dx: number, dy: number): void {
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no vertices`);
    }
    const point = element.points[this.pointIndex];
    if (point === undefined) {
      throw new Error(`Element "${this.id}" has no point at index ${this.pointIndex}`);
    }
    point.x += dx;
    point.y += dy;
  }

  execute(doc: ScgDocument): void {
    this.shiftVertex(doc, this.dx, this.dy);
  }

  undo(doc: ScgDocument): void {
    this.shiftVertex(doc, -this.dx, -this.dy);
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof MoveVertexCommand &&
      next.id === this.id &&
      next.pointIndex === this.pointIndex &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      return new MoveVertexCommand(this.id, this.pointIndex, this.dx + next.dx, this.dy + next.dy, this.mergeKey);
    }
    return null;
  }
}

export class SetSystemIdtfCommand implements ScgCommand {
  readonly label = 'Edit system identifier';
  private readonly id: string;
  private readonly newSystemIdtf: string;
  private readonly mergeKey?: string;
  private prevSystemIdtf = '';

  /** `mergeKey` chains consecutive edits of the same field into one undo step (see `mergeWith`). */
  constructor(id: string, newSystemIdtf: string, mergeKey?: string) {
    this.id = id;
    this.newSystemIdtf = newSystemIdtf;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    this.prevSystemIdtf = element.systemIdtf;
    element.systemIdtf = this.newSystemIdtf;
  }

  undo(doc: ScgDocument): void {
    requireElement(doc, this.id).systemIdtf = this.prevSystemIdtf;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetSystemIdtfCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      // The merged command undoes to the value before the *first* edit of the chain.
      const merged = new SetSystemIdtfCommand(this.id, next.newSystemIdtf, this.mergeKey);
      merged.prevSystemIdtf = this.prevSystemIdtf;
      return merged;
    }
    return null;
  }
}

export class SetMainIdtfCommand implements ScgCommand {
  readonly label = 'Edit main identifier';
  private readonly id: string;
  private readonly lang: string;
  private readonly newValue: string;
  private readonly mergeKey?: string;
  private prevValue: string | undefined;

  /** `mergeKey` chains consecutive edits of the same language field into one undo step. */
  constructor(id: string, lang: string, newValue: string, mergeKey?: string) {
    if (!isValidSystemIdtf(lang)) {
      throw new Error(`Invalid language system identifier "${lang}"`);
    }
    this.id = id;
    this.lang = lang;
    this.newValue = newValue;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    this.prevValue = Object.hasOwn(element.mainIdtfs, this.lang) ? element.mainIdtfs[this.lang] : undefined;
    if (this.newValue === '') {
      delete element.mainIdtfs[this.lang];
    } else {
      element.mainIdtfs[this.lang] = this.newValue;
    }
  }

  undo(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    if (this.prevValue === undefined) {
      delete element.mainIdtfs[this.lang];
    } else {
      element.mainIdtfs[this.lang] = this.prevValue;
    }
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetMainIdtfCommand &&
      next.id === this.id &&
      next.lang === this.lang &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const merged = new SetMainIdtfCommand(this.id, this.lang, next.newValue, this.mergeKey);
      merged.prevValue = this.prevValue;
      return merged;
    }
    return null;
  }
}

export class SetNodeTypeCommand implements ScgCommand {
  readonly label = 'Change node type';
  private readonly id: string;
  private readonly newType: number;
  private prevType: number | undefined;
  private prevInferredType: number | undefined;

  constructor(id: string, newType: number) {
    if (!isValidNodeScType(newType)) {
      throw new Error(`Invalid node scType: 0x${newType.toString(16)}`);
    }
    this.id = id;
    this.newType = newType;
  }

  execute(doc: ScgDocument): void {
    const node = requireNode(doc, this.id);
    if (this.prevType === undefined) {
      this.prevType = node.scType;
      this.prevInferredType = node.inferredScType;
    }
    node.scType = this.newType;
    delete node.inferredScType;
  }

  undo(doc: ScgDocument): void {
    if (this.prevType === undefined) {
      throw new Error(`SetNodeTypeCommand for "${this.id}" cannot undo before execute`);
    }
    const node = requireNode(doc, this.id);
    node.scType = this.prevType;
    if (this.prevInferredType !== undefined) {
      node.inferredScType = this.prevInferredType;
    } else {
      delete node.inferredScType;
    }
  }
}

export class SetPairTypeCommand implements ScgCommand {
  readonly label = 'Change pair type';
  private readonly id: string;
  private readonly newType: number;
  private prevType: number | undefined;
  private prevLegacyType: string | undefined;

  constructor(id: string, newType: number) {
    if (!isValidPairScType(newType)) {
      throw new Error(`Invalid pair scType: 0x${newType.toString(16)}`);
    }
    this.id = id;
    this.newType = newType;
  }

  execute(doc: ScgDocument): void {
    const pair = requirePair(doc, this.id);
    if (this.prevType === undefined) {
      this.prevType = pair.scType;
      this.prevLegacyType = pair.extra?.[GWF_LEGACY_TYPE_KEY];
    }
    pair.scType = this.newType;
    if (pair.extra !== undefined && Object.hasOwn(pair.extra, GWF_LEGACY_TYPE_KEY)) {
      delete pair.extra[GWF_LEGACY_TYPE_KEY];
      if (Object.keys(pair.extra).length === 0) delete pair.extra;
    }
  }

  undo(doc: ScgDocument): void {
    if (this.prevType === undefined) {
      throw new Error(`SetPairTypeCommand for "${this.id}" cannot undo before execute`);
    }
    const pair = requirePair(doc, this.id);
    pair.scType = this.prevType;
    if (this.prevLegacyType !== undefined) {
      pair.extra ??= {};
      pair.extra[GWF_LEGACY_TYPE_KEY] = this.prevLegacyType;
    } else if (pair.extra !== undefined && Object.hasOwn(pair.extra, GWF_LEGACY_TYPE_KEY)) {
      delete pair.extra[GWF_LEGACY_TYPE_KEY];
      if (Object.keys(pair.extra).length === 0) delete pair.extra;
    }
  }
}

export class SetContentCommand implements ScgCommand {
  readonly label = 'Change node content';
  private readonly id: string;
  private readonly newContent: ScgContent;
  private readonly mergeKey?: string;
  private prevContent: ScgContent | undefined;
  private prevScType: number | undefined;

  /** `mergeKey` chains consecutive edits of the same node content into one undo step. */
  constructor(id: string, newContent: ScgContent, mergeKey?: string) {
    this.id = id;
    this.newContent = { ...newContent };
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const node = requireNode(doc, this.id);
    if (this.prevContent === undefined) this.prevContent = { ...node.content };
    if (this.prevScType === undefined) this.prevScType = node.scType;
    node.content = { ...this.newContent };
    node.scType = syncNodeLinkBit(this.prevScType, this.newContent.kind !== 'empty', true);
  }

  undo(doc: ScgDocument): void {
    if (this.prevContent === undefined || this.prevScType === undefined) {
      throw new Error(`SetContentCommand for "${this.id}" cannot undo before execute`);
    }
    const node = requireNode(doc, this.id);
    node.content = { ...this.prevContent };
    node.scType = this.prevScType;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetContentCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const merged = new SetContentCommand(this.id, next.newContent, this.mergeKey);
      if (this.prevContent !== undefined) merged.prevContent = { ...this.prevContent };
      if (this.prevScType !== undefined) merged.prevScType = this.prevScType;
      return merged;
    }
    return null;
  }
}

export class SetPointsCommand implements ScgCommand {
  readonly label = 'Edit shape points';
  private readonly id: string;
  private readonly newPoints: Point[];
  private readonly mergeKey?: string;
  private prevPoints: Point[] | undefined;

  constructor(id: string, newPoints: readonly Point[], mergeKey?: string) {
    this.id = id;
    this.newPoints = newPoints.map((p) => ({ x: p.x, y: p.y }));
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no points array`);
    }
    if (element.kind === 'bus' && this.newPoints.length < 2) {
      throw new Error(`Bus "${this.id}" needs at least two points`);
    }
    if (element.kind === 'contour' && this.newPoints.length < 3) {
      throw new Error(`Contour "${this.id}" needs at least three points`);
    }
    if (this.prevPoints === undefined) {
      this.prevPoints = element.points.map((p) => ({ x: p.x, y: p.y }));
    }
    element.points = this.newPoints.map((p) => ({ x: p.x, y: p.y }));
  }

  undo(doc: ScgDocument): void {
    if (this.prevPoints === undefined) {
      throw new Error(`SetPointsCommand for "${this.id}" cannot undo before execute`);
    }
    const element = requireElement(doc, this.id);
    if (element.kind === 'node') {
      throw new Error(`Element "${this.id}" is a node and has no points array`);
    }
    element.points = this.prevPoints.map((p) => ({ x: p.x, y: p.y }));
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetPointsCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const merged = new SetPointsCommand(this.id, next.newPoints, this.mergeKey);
      if (this.prevPoints !== undefined) {
        merged.prevPoints = this.prevPoints.map((p) => ({ x: p.x, y: p.y }));
      }
      return merged;
    }
    return null;
  }
}

export class SetParentCommand implements ScgCommand {
  readonly label = 'Move to contour';
  private readonly id: string;
  private readonly newParentId: string;
  private prevParentId: string | undefined;

  constructor(id: string, newParentId: string) {
    this.id = id;
    this.newParentId = newParentId;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    if (this.newParentId !== NO_PARENT) {
      const target = doc.elements.get(this.newParentId);
      if (target === undefined) throw new Error(`Target parent "${this.newParentId}" does not exist`);
      if (target.kind !== 'contour') {
        throw new Error(`Target parent "${this.newParentId}" is a ${target.kind}, not a contour`);
      }
    }
    if (element.kind === 'contour' && this.newParentId !== NO_PARENT) {
      let current = this.newParentId;
      const visited = new Set<string>();
      while (current !== NO_PARENT && !visited.has(current)) {
        if (current === this.id) {
          throw new Error(`Moving contour "${this.id}" into "${this.newParentId}" would create a parent cycle`);
        }
        visited.add(current);
        const parent = doc.elements.get(current);
        if (parent?.kind !== 'contour') break;
        current = parent.parentId;
      }
    }
    this.prevParentId = element.parentId;
    element.parentId = this.newParentId;
  }

  undo(doc: ScgDocument): void {
    if (this.prevParentId === undefined) {
      throw new Error(`SetParentCommand for "${this.id}" cannot undo before execute`);
    }
    requireElement(doc, this.id).parentId = this.prevParentId;
  }
}

export interface ReconnectPairPatch {
  readonly beginId?: string;
  readonly endId?: string;
  readonly beginDot?: number;
  readonly endDot?: number;
}

export class ReconnectPairCommand implements ScgCommand {
  readonly label = 'Reconnect pair';
  private readonly id: string;
  private readonly patch: ReconnectPairPatch;
  private prev: { beginId: string; endId: string; beginDot: number; endDot: number } | undefined;

  constructor(id: string, patch: ReconnectPairPatch) {
    this.id = id;
    this.patch = { ...patch };
  }

  execute(doc: ScgDocument): void {
    const pair = requirePair(doc, this.id);
    if (this.patch.beginId !== undefined && !doc.elements.has(this.patch.beginId)) {
      throw new Error(`Begin object "${this.patch.beginId}" does not exist`);
    }
    if (this.patch.endId !== undefined && !doc.elements.has(this.patch.endId)) {
      throw new Error(`End object "${this.patch.endId}" does not exist`);
    }
    this.prev = {
      beginId: pair.beginId,
      endId: pair.endId,
      beginDot: pair.beginDot,
      endDot: pair.endDot,
    };
    if (this.patch.beginId !== undefined) pair.beginId = this.patch.beginId;
    if (this.patch.endId !== undefined) pair.endId = this.patch.endId;
    if (this.patch.beginDot !== undefined) pair.beginDot = this.patch.beginDot;
    if (this.patch.endDot !== undefined) pair.endDot = this.patch.endDot;
  }

  undo(doc: ScgDocument): void {
    if (this.prev === undefined) {
      throw new Error(`ReconnectPairCommand for "${this.id}" cannot undo before execute`);
    }
    const pair = requirePair(doc, this.id);
    pair.beginId = this.prev.beginId;
    pair.endId = this.prev.endId;
    pair.beginDot = this.prev.beginDot;
    pair.endDot = this.prev.endDot;
  }
}

export class ReversePairCommand implements ScgCommand {
  readonly label = 'Reverse pair';
  private readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  private flip(doc: ScgDocument): void {
    const pair = requirePair(doc, this.id);
    const oldBeginId = pair.beginId;
    const oldBeginDot = pair.beginDot;
    pair.beginId = pair.endId;
    pair.endId = oldBeginId;
    pair.beginDot = pair.endDot;
    pair.endDot = oldBeginDot;
    pair.points.reverse();
  }

  execute(doc: ScgDocument): void {
    this.flip(doc);
  }

  undo(doc: ScgDocument): void {
    this.flip(doc);
  }
}

/* ----------------------------------------------------- cascade delete */

export interface DeleteOptions {
  /** If true, recursively delete elements inside deleted contours; if false (default), reparent them to the nearest surviving ancestor. */
  deleteContourChildren?: boolean;
}

const DELETE_ORDER: readonly ElementKind[] = ['pair', 'bus', 'node', 'contour'];

export function createDeleteCommand(
  doc: ScgDocument,
  ids: readonly string[],
  options: DeleteOptions = {},
): CompositeCommand {
  const deleteContourChildren = options.deleteContourChildren ?? false;
  const toDelete = new Set<string>();
  for (const id of ids) {
    requireElement(doc, id);
    toDelete.add(id);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const element of doc.elements.values()) {
      if (toDelete.has(element.id)) continue;
      if (deleteContourChildren && toDelete.has(element.parentId)) {
        toDelete.add(element.id);
        changed = true;
        continue;
      }
      if (element.kind === 'bus' && toDelete.has(element.ownerId)) {
        toDelete.add(element.id);
        changed = true;
        continue;
      }
      if (element.kind === 'pair' && (toDelete.has(element.beginId) || toDelete.has(element.endId))) {
        toDelete.add(element.id);
        changed = true;
      }
    }
  }

  const commands: ScgCommand[] = [];

  if (!deleteContourChildren) {
    const survivingParentOf = (parentId: string): string => {
      let current = parentId;
      const visited = new Set<string>();
      while (current !== NO_PARENT && toDelete.has(current) && !visited.has(current)) {
        visited.add(current);
        const parent = doc.elements.get(current);
        if (parent === undefined) return NO_PARENT;
        current = parent.parentId;
      }
      return toDelete.has(current) ? NO_PARENT : current;
    };

    for (const element of doc.elements.values()) {
      if (toDelete.has(element.id)) continue;
      if (toDelete.has(element.parentId)) {
        commands.push(new SetParentCommand(element.id, survivingParentOf(element.parentId)));
      }
    }
  }

  for (const kind of DELETE_ORDER) {
    for (const element of doc.elements.values()) {
      if (element.kind === kind && toDelete.has(element.id)) {
        commands.push(new RemoveElementCommand(element.id));
      }
    }
  }

  const label = toDelete.size === 1 ? 'Delete element' : `Delete ${toDelete.size} elements`;
  return new CompositeCommand(label, commands);
}

/* ----------------------------------------------------- layout command */

export interface LayoutState {
  readonly nodePositions: ReadonlyMap<string, Point>;
  readonly pairShapes: ReadonlyMap<
    string,
    { readonly points: readonly Point[]; readonly beginDot: number; readonly endDot: number }
  >;
  readonly busPoints: ReadonlyMap<string, readonly Point[]>;
  readonly contourPoints: ReadonlyMap<string, readonly Point[]>;
}

export function captureLayoutState(doc: ScgDocument): LayoutState {
  const nodePositions = new Map<string, Point>();
  const pairShapes = new Map<string, { points: Point[]; beginDot: number; endDot: number }>();
  const busPoints = new Map<string, Point[]>();
  const contourPoints = new Map<string, Point[]>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      nodePositions.set(el.id, { x: el.pos.x, y: el.pos.y });
    } else if (el.kind === 'pair') {
      pairShapes.set(el.id, {
        points: el.points.map((p) => ({ x: p.x, y: p.y })),
        beginDot: el.beginDot,
        endDot: el.endDot,
      });
    } else if (el.kind === 'bus') {
      busPoints.set(
        el.id,
        el.points.map((p) => ({ x: p.x, y: p.y })),
      );
    } else {
      contourPoints.set(
        el.id,
        el.points.map((p) => ({ x: p.x, y: p.y })),
      );
    }
  }
  return { nodePositions, pairShapes, busPoints, contourPoints };
}

function applyLayoutState(doc: ScgDocument, state: LayoutState): void {
  for (const [id, pos] of state.nodePositions) {
    const el = doc.elements.get(id);
    if (el?.kind === 'node') el.pos = { x: pos.x, y: pos.y };
  }
  for (const [id, shape] of state.pairShapes) {
    const el = doc.elements.get(id);
    if (el?.kind === 'pair') {
      el.points = shape.points.map((p) => ({ x: p.x, y: p.y }));
      el.beginDot = shape.beginDot;
      el.endDot = shape.endDot;
    }
  }
  for (const [id, pts] of state.busPoints) {
    const el = doc.elements.get(id);
    if (el?.kind === 'bus') el.points = pts.map((p) => ({ x: p.x, y: p.y }));
  }
  for (const [id, pts] of state.contourPoints) {
    const el = doc.elements.get(id);
    if (el?.kind === 'contour') el.points = pts.map((p) => ({ x: p.x, y: p.y }));
  }
}

export class ApplyLayoutCommand implements ScgCommand {
  readonly label = 'Auto-layout';
  private readonly after: LayoutState;
  private before: LayoutState | undefined;

  constructor(after: LayoutState, before?: LayoutState) {
    this.after = after;
    this.before = before;
  }

  execute(doc: ScgDocument): void {
    this.before ??= captureLayoutState(doc);
    applyLayoutState(doc, this.after);
  }

  undo(doc: ScgDocument): void {
    if (this.before === undefined) {
      throw new Error('ApplyLayoutCommand cannot undo before execute');
    }
    applyLayoutState(doc, this.before);
  }
}
