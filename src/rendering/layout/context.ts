/*
 * Layout working state: scope tree, bus index, incident pairs and the helpers every phase
 * needs (scope proxies, subtree translation, node extents).
 */

import { NO_PARENT } from '../../core/document.ts';
import {
  buildDisplayLabelResolver,
  getDisplayIdtf,
  type Point,
  type ScgContour,
  type ScgDocument,
  type ScgElement,
  type ScgNode,
  type ScgPair,
} from '../../core/model.ts';
import { NODE_RADIUS, estimateLinkBox, isVisibleLink } from '../geometry.ts';
import {
  DEFAULT_COMPONENT_GAP,
  DEFAULT_CONTOUR_PADDING,
  DEFAULT_LAYER_GAP_X,
  DEFAULT_ROW_GAP_Y,
  MAX_LABEL_EXTENT_PX,
  type ExtentBox,
  type LayoutContext,
  type LayoutOptions,
  type ResolvedLayoutOptions,
} from './types.ts';

/** Appends `item` to the list stored under `key`, creating the list on first use. */
export function addToList<T>(map: Map<string, T[]>, key: string, item: T): void {
  let list = map.get(key);
  if (list === undefined) {
    list = [];
    map.set(key, list);
  }
  list.push(item);
}

function sanitizeSpacing(value: number | undefined, fallback: number, min: number): number {
  return value !== undefined && Number.isFinite(value) && value >= min ? value : fallback;
}

function sanitizeFinitePoint(p: Point): Point {
  return { x: Number.isFinite(p.x) ? p.x : 0, y: Number.isFinite(p.y) ? p.y : 0 };
}

/** Fills unspecified or non-finite `LayoutOptions` fields with default spacing constants (LA-C2). */
export function resolveLayoutOptions(options: LayoutOptions): ResolvedLayoutOptions {
  return {
    layerGapX: sanitizeSpacing(options.layerGapX, DEFAULT_LAYER_GAP_X, 1),
    rowGapY: sanitizeSpacing(options.rowGapY, DEFAULT_ROW_GAP_Y, 1),
    componentGap: sanitizeSpacing(options.componentGap, DEFAULT_COMPONENT_GAP, 1),
    contourPadding: sanitizeSpacing(options.contourPadding, DEFAULT_CONTOUR_PADDING, 0),
  };
}

function ancestorChainFromMap(effectiveParent: ReadonlyMap<string, string>, elementId: string): string[] {
  const chain: string[] = [];
  let cur = effectiveParent.get(elementId) ?? NO_PARENT;
  while (cur !== NO_PARENT) {
    chain.push(cur);
    cur = effectiveParent.get(cur) ?? NO_PARENT;
  }
  chain.push(NO_PARENT);
  return chain;
}

/** Builds the scope tree and indexes; positions start as sanitized copies of the document's coordinates. */
export function createLayoutContext(doc: ScgDocument, options: LayoutOptions): LayoutContext {
  const nodePositions = new Map<string, Point>();
  const pairShapes = new Map<string, { points: Point[]; beginDot: number; endDot: number }>();
  const busPoints = new Map<string, Point[]>();
  const contourPoints = new Map<string, Point[]>();
  const origNodePos = new Map<string, Point>();

  for (const el of doc.elements.values()) {
    if (el.kind === 'node') {
      const safePos = sanitizeFinitePoint(el.pos);
      origNodePos.set(el.id, { x: safePos.x, y: safePos.y });
      nodePositions.set(el.id, { x: safePos.x, y: safePos.y });
    } else if (el.kind === 'pair') {
      pairShapes.set(el.id, { points: [], beginDot: 0, endDot: 0 });
    } else if (el.kind === 'bus') {
      busPoints.set(el.id, el.points.map(sanitizeFinitePoint));
    } else {
      contourPoints.set(el.id, el.points.map(sanitizeFinitePoint));
    }
  }

  // Cycle-safe contour hierarchy: a dangling parent or a parent cycle puts the contour at the top level.
  const contourIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'contour') contourIds.add(el.id);
  }

  const effectiveParent = new Map<string, string>();
  for (const el of doc.elements.values()) {
    let parentId = el.parentId;
    if (parentId !== NO_PARENT && !contourIds.has(parentId)) parentId = NO_PARENT;
    if (el.kind === 'contour' && parentId !== NO_PARENT) {
      const seen = new Set<string>([el.id]);
      let cur: string = parentId;
      while (cur !== NO_PARENT) {
        if (seen.has(cur)) {
          parentId = NO_PARENT;
          break;
        }
        seen.add(cur);
        const pEl = doc.elements.get(cur);
        cur = pEl?.kind === 'contour' && contourIds.has(pEl.parentId) ? pEl.parentId : NO_PARENT;
      }
    }
    effectiveParent.set(el.id, parentId);
  }

  // Bus index and incident pairs (bus ends resolved to their owner nodes) built before scope assignment
  // so buses and pairs with `parentId === NO_PARENT` attach to their geometric owner/LCA contour (LA-C4/LA-C5).
  const busOwner = new Map<string, string>();
  const hasBus = new Set<string>();
  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') {
      busOwner.set(el.id, el.ownerId);
      hasBus.add(el.ownerId);
    }
  }
  const ownerOf = (id: string): string => busOwner.get(id) ?? id;

  const directNodesByScope = new Map<string, ScgNode[]>();
  const directContoursByScope = new Map<string, ScgContour[]>();
  const descendantsByScope = new Map<string, string[]>();
  for (const el of doc.elements.values()) {
    let scopeId = effectiveParent.get(el.id) ?? NO_PARENT;
    if (el.kind === 'node') {
      addToList(directNodesByScope, scopeId, el);
    } else if (el.kind === 'contour') {
      addToList(directContoursByScope, scopeId, el);
    } else if (el.kind === 'bus') {
      scopeId = effectiveParent.get(el.ownerId) ?? scopeId;
    } else if (el.kind === 'pair') {
      const begId = ownerOf(el.beginId);
      const endId = ownerOf(el.endId);
      const begEl = doc.elements.get(begId);
      const endEl = doc.elements.get(endId);
      if (begEl !== undefined && endEl !== undefined && begEl.kind !== 'pair' && endEl.kind !== 'pair') {
        const beginAnc = ancestorChainFromMap(effectiveParent, begId);
        const endAnc = new Set(ancestorChainFromMap(effectiveParent, endId));
        scopeId = beginAnc.find((a) => endAnc.has(a)) ?? NO_PARENT;
      }
    }
    if (scopeId !== NO_PARENT) addToList(descendantsByScope, scopeId, el.id);
  }

  // Post-order list of scopes (deepest first), ending with NO_PARENT (iterative — LA-C1).
  const scopeOrder: string[] = [];
  const visitedScopes = new Set<string>();
  const visitScope = (rootContourId: string): void => {
    if (visitedScopes.has(rootContourId)) return;
    const stack: { readonly id: string; readonly children: readonly ScgContour[]; idx: number }[] = [
      { id: rootContourId, children: directContoursByScope.get(rootContourId) ?? [], idx: 0 },
    ];
    visitedScopes.add(rootContourId);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.idx >= frame.children.length) {
        scopeOrder.push(frame.id);
        stack.pop();
        continue;
      }
      const child = frame.children[frame.idx++]!;
      if (!visitedScopes.has(child.id)) {
        visitedScopes.add(child.id);
        stack.push({ id: child.id, children: directContoursByScope.get(child.id) ?? [], idx: 0 });
      }
    }
  };
  for (const topContour of directContoursByScope.get(NO_PARENT) ?? []) {
    visitScope(topContour.id);
  }
  for (const cid of contourIds) visitScope(cid);
  scopeOrder.push(NO_PARENT);

  const incidentPairs = new Map<string, ScgPair[]>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    const b = ownerOf(el.beginId);
    const e = ownerOf(el.endId);
    addToList(incidentPairs, b, el);
    if (e !== b) addToList(incidentPairs, e, el);
  }

  // Document insertion rank for deterministic ordering.
  const orderRank = new Map<string, number>();
  let rankIdx = 0;
  for (const id of doc.elements.keys()) orderRank.set(id, rankIdx++);

  return {
    doc,
    options: resolveLayoutOptions(options),
    positions: { nodePositions, pairShapes, busPoints, contourPoints },
    contourIds,
    effectiveParent,
    directNodesByScope,
    directContoursByScope,
    descendantsByScope,
    scopeOrder,
    busOwner,
    hasBus,
    incidentPairs,
    contourBoxes: new Map(),
    orderRank,
    origNodePos,
    resolveLabel: buildDisplayLabelResolver(doc, 'lang_ru', { hideSyntheticSets: true }),
  };
}

/* --------------------------------------------------------------- helpers */

/** The node a pair end refers to: a bus id resolves to its owner, anything else to itself. */
export function resolveBus(ctx: LayoutContext, id: string): string {
  return ctx.busOwner.get(id) ?? id;
}

/** `[NO_PARENT, ..., scope]` — the chain of scopes from the root down to the element's scope. */
export function ancestorChainOf(ctx: LayoutContext, elementId: string): string[] {
  const chain: string[] = [];
  let cur = ctx.effectiveParent.get(elementId) ?? NO_PARENT;
  while (cur !== NO_PARENT) {
    chain.push(cur);
    cur = ctx.effectiveParent.get(cur) ?? NO_PARENT;
  }
  chain.push(NO_PARENT);
  return chain;
}

/** Maps any element id to its direct-child proxy inside `scopeId`, or `undefined` if outside `scopeId`. */
export function proxyInScope(ctx: LayoutContext, elementId: string, scopeId: string): string | undefined {
  const resolved = resolveBus(ctx, elementId);
  const el = ctx.doc.elements.get(resolved);
  if (el === undefined || el.kind === 'pair') return undefined;
  let curId = resolved;
  let curParent = ctx.effectiveParent.get(curId) ?? NO_PARENT;
  while (curParent !== scopeId) {
    if (curParent === NO_PARENT) return undefined;
    curId = curParent;
    curParent = ctx.effectiveParent.get(curId) ?? NO_PARENT;
  }
  return curId;
}

/**
 * Moves an element by `(dx, dy)`; contours take their whole subtree with them. `moved` guards
 * against visiting an element twice when callers translate overlapping sets.
 */
export function translateSubtree(
  ctx: LayoutContext,
  elementId: string,
  dx: number,
  dy: number,
  moved = new Set<string>(),
): void {
  if (dx === 0 && dy === 0) return;
  const stack: string[] = [elementId];
  const { nodePositions, pairShapes, busPoints, contourPoints } = ctx.positions;
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    if (moved.has(currentId)) continue;
    moved.add(currentId);
    const el = ctx.doc.elements.get(currentId);
    if (el === undefined) continue;
    if (el.kind === 'node') {
      const p = nodePositions.get(el.id);
      if (p !== undefined) nodePositions.set(el.id, { x: p.x + dx, y: p.y + dy });
    } else if (el.kind === 'pair') {
      const shape = pairShapes.get(el.id);
      if (shape !== undefined) {
        shape.points = shape.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
      }
    } else if (el.kind === 'bus') {
      const pts = busPoints.get(el.id);
      if (pts !== undefined) {
        busPoints.set(
          el.id,
          pts.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
        );
      }
    } else {
      const pts = contourPoints.get(el.id);
      if (pts !== undefined) {
        contourPoints.set(
          el.id,
          pts.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })),
        );
      }
      const box = ctx.contourBoxes.get(el.id);
      if (box !== undefined) {
        ctx.contourBoxes.set(el.id, {
          minX: box.minX + dx,
          minY: box.minY + dy,
          maxX: box.maxX + dx,
          maxY: box.maxY + dy,
        });
      }
      const children = ctx.descendantsByScope.get(el.id);
      if (children !== undefined) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]!);
        }
      }
    }
  }
}

/**
 * Estimates display label width for italic 600 13px system-ui without DOM Canvas `measureText`,
 * accounting for wider Cyrillic glyphs and narrower punctuation/thin Latin characters.
 */
export function estimateLabelWidth(label: string): number {
  if (label.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < label.length; i++) {
    const ch = label[i]!;
    if (/[ilI1.,:;'|! ]/.test(ch)) {
      sum += 4.4;
    } else if (/[\u0410-\u042F\u0401]/.test(ch)) {
      sum += 9.0;
    } else if (/[\u0400-\u04FF]/.test(ch)) {
      sum += 7.8;
    } else if (/[A-Z]/.test(ch)) {
      sum += 8.2;
    } else {
      sum += 7.4;
    }
  }
  return Math.min(MAX_LABEL_EXTENT_PX, Math.ceil(sum + 12));
}

/** Space a node needs around its centre: the link card, or the glyph plus its label. */
export function nodeExtent(node: ScgNode, resolveLabel?: (el: ScgElement) => string): ExtentBox {
  if (isVisibleLink(node)) {
    const box = estimateLinkBox(node);
    return { left: box.width / 2, right: box.width / 2, top: box.height / 2, bottom: box.height / 2 };
  }
  const labelW = estimateLabelWidth(resolveLabel !== undefined ? resolveLabel(node) : getDisplayIdtf(node));
  return {
    left: NODE_RADIUS + 6,
    right: Math.max(NODE_RADIUS + 8, NODE_RADIUS + 6 + labelW),
    top: NODE_RADIUS + 18,
    bottom: NODE_RADIUS + 8,
  };
}
