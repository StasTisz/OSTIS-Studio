/*
 * Creation passes for incoming Stage 2 `ScMemoryDelta` batches:
 * topologically orders nested contours, builds nodes with OSTIS 0.10 type validation,
 * and orders pair-on-pair creations while enforcing unique IDs and 1-to-1 `ScAddr` ownership.
 */

import { AddElementCommand, buildContour, buildNode, buildPair } from '../core/commands.ts';
import { NO_PARENT } from '../core/document.ts';
import type { ScgCommand } from '../core/history.ts';
import { isValidSystemIdtf, type ScgDocument } from '../core/model.ts';
import type { SemanticElementProjection } from '../core/ostisBoundary.ts';
import { isValidNodeScType, isValidPairScType } from '../core/types.ts';
import { collectDesiredExtraContours, emitVisualAliasInContour } from './externalDeltaAliases.ts';
import { sanitizeScAddr, type ScAddrClaimTracker } from './externalDeltaHelpers.ts';

const DEFAULT_CONTOUR_POINTS = [
  { x: 0, y: 0 },
  { x: 160, y: 0 },
  { x: 160, y: 100 },
  { x: 0, y: 100 },
] as const;

/** Mutable live pair endpoint record tracked across Phase 2 creates and Phase 3 alias cleanups. */
export interface LivePairEndpoints {
  readonly beginId: string;
  readonly endId: string;
  readonly beginDot: number;
  readonly endDot: number;
}

/** Mutable scratch context threaded through external-delta element creation passes. */
export interface DeltaCreateContext {
  readonly doc: ScgDocument;
  readonly knownElementIds: Set<string>;
  readonly validContours: Set<string>;
  readonly allDeletedIds: ReadonlySet<string>;
  readonly reservedCreateIds: ReadonlySet<string>;
  readonly projectionIdToLocalId: ReadonlyMap<string, string>;
  readonly addrTracker: ScAddrClaimTracker;
  readonly currentContourParents: Map<string, string>;
  readonly effectiveParentById: Map<string, string>;
  readonly livePairEndpoints: Map<string, LivePairEndpoints>;
  readonly removedInPhase3: Set<string>;
  readonly replacedInPhase3: Map<string, string>;
  readonly commands: ScgCommand[];
  readonly createdIds: string[];
  readonly warnings: string[];
}

/** Translates a projection element id to its local document id when remapped via `scAddr`. */
export function mapProjId(id: string, projectionIdToLocalId: ReadonlyMap<string, string>): string {
  return projectionIdToLocalId.get(id) ?? id;
}

/** Resolves a projection `parentId` to an existing non-self contour id, falling back to `NO_PARENT`. */
export function resolveParentId(
  rawParentId: string,
  projectionIdToLocalId: ReadonlyMap<string, string>,
  contourIds: ReadonlySet<string>,
  selfId: string,
  warnings: string[],
): string {
  if (rawParentId === NO_PARENT) return NO_PARENT;
  const mapped = mapProjId(rawParentId, projectionIdToLocalId);
  if (mapped !== selfId && contourIds.has(mapped)) return mapped;
  warnings.push(`External delta element "${selfId}": unknown parent contour "${rawParentId}", normalized to root`);
  return NO_PARENT;
}

function sanitizeMainIdtfs(
  elementId: string,
  mainIdtfs: Readonly<Record<string, string>>,
  warnings: string[],
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [lang, value] of Object.entries(mainIdtfs)) {
    if (value.length === 0) continue;
    if (!isValidSystemIdtf(lang) || lang === '__proto__') {
      warnings.push(`External delta "${elementId}": skipped invalid language idtf "${lang}"`);
      continue;
    }
    clean[lang] = value;
  }
  return clean;
}

function collectUniqueByKind(
  items: readonly SemanticElementProjection[],
  kind: SemanticElementProjection['kind'],
  knownElementIds: ReadonlySet<string>,
  warnings: string[],
): SemanticElementProjection[] {
  const result: SemanticElementProjection[] = [];
  const seen = new Set<string>();
  for (const proj of items) {
    if (proj.kind !== kind) continue;
    if (proj.id.length === 0 || proj.id === NO_PARENT) {
      warnings.push(`External delta: reserved or empty element id "${proj.id}", skipped`);
      continue;
    }
    if (knownElementIds.has(proj.id) || seen.has(proj.id)) {
      warnings.push(`External delta: duplicate element id "${proj.id}", skipped`);
      continue;
    }
    seen.add(proj.id);
    result.push(proj);
  }
  return result;
}

/**
 * Computes the subset of `candidateCreated` projections whose dependencies will actually resolve in
 * Phase 2 (valid contour/node IDs plus pairs whose mapped endpoints exist in surviving `doc` or
 * earlier resolvable creates). Prevents uncreatable Phase-2 pairs from falsely rescuing pairs from cascade-delete.
 */
export function computeResolvableCreatedIds(
  doc: ScgDocument,
  candidateCreated: readonly SemanticElementProjection[],
  projectionIdToLocalId: ReadonlyMap<string, string>,
  staticDeletes: ReadonlySet<string>,
): Set<string> {
  const availableIds = new Set<string>();
  for (const id of doc.elements.keys()) {
    if (!staticDeletes.has(id)) availableIds.add(id);
  }
  const resolvable = new Set<string>();
  const pendingPairs: SemanticElementProjection[] = [];
  for (const proj of candidateCreated) {
    if (proj.id.length === 0 || proj.id === NO_PARENT || availableIds.has(proj.id)) continue;
    if (proj.kind === 'contour' || (proj.kind === 'node' && isValidNodeScType(proj.scType))) {
      resolvable.add(proj.id);
      availableIds.add(proj.id);
    } else if (proj.kind === 'pair' && isValidPairScType(proj.scType)) {
      pendingPairs.push(proj);
    }
  }
  let progress = true;
  while (progress) {
    progress = false;
    for (const proj of pendingPairs) {
      if (resolvable.has(proj.id) || proj.beginId === undefined || proj.endId === undefined) continue;
      const b = mapProjId(proj.beginId, projectionIdToLocalId);
      const e = mapProjId(proj.endId, projectionIdToLocalId);
      if (availableIds.has(b) && availableIds.has(e)) {
        resolvable.add(proj.id);
        availableIds.add(proj.id);
        progress = true;
      }
    }
  }
  return resolvable;
}

/** Plans `AddElementCommand`s for newly created contours in parent-before-child topological order. */
export function planCreatedContours(items: readonly SemanticElementProjection[], ctx: DeltaCreateContext): void {
  const pending = collectUniqueByKind(items, 'contour', ctx.knownElementIds, ctx.warnings);
  const placed = new Set<string>();

  const emitContour = (proj: SemanticElementProjection, parentId: string): void => {
    const validAddr = sanitizeScAddr(proj.id, proj.scAddr, ctx.warnings);
    ctx.addrTracker.claimForCreated(proj.id, validAddr, ctx.commands);
    const contour = buildContour(
      ctx.doc,
      {
        systemIdtf: proj.systemIdtf,
        mainIdtfs: sanitizeMainIdtfs(proj.id, proj.mainIdtfs, ctx.warnings),
        parentId,
        points: DEFAULT_CONTOUR_POINTS.map((p) => ({ ...p })),
      },
      proj.id,
    );
    if (validAddr !== undefined) contour.scAddr = validAddr;
    ctx.commands.push(new AddElementCommand(contour));
    ctx.createdIds.push(contour.id);
    ctx.knownElementIds.add(contour.id);
    ctx.validContours.add(contour.id);
    ctx.currentContourParents.set(contour.id, parentId);
    ctx.effectiveParentById.set(contour.id, parentId);
    placed.add(contour.id);
  };

  let progress = true;
  while (progress) {
    progress = false;
    for (const proj of pending) {
      if (placed.has(proj.id)) continue;
      const mappedParent =
        proj.parentId === NO_PARENT ? NO_PARENT : mapProjId(proj.parentId, ctx.projectionIdToLocalId);
      if (mappedParent !== NO_PARENT && !ctx.validContours.has(mappedParent)) continue;
      emitContour(proj, mappedParent);
      progress = true;
    }
  }
  for (const proj of pending) {
    if (placed.has(proj.id)) continue;
    const parentId = resolveParentId(
      proj.parentId,
      ctx.projectionIdToLocalId,
      ctx.validContours,
      proj.id,
      ctx.warnings,
    );
    emitContour(proj, parentId);
  }
}

/** Plans `AddElementCommand`s for newly created nodes, validating OSTIS 0.10 `scType` masks. */
export function planCreatedNodes(items: readonly SemanticElementProjection[], ctx: DeltaCreateContext): void {
  const pending = collectUniqueByKind(items, 'node', ctx.knownElementIds, ctx.warnings);
  for (const proj of pending) {
    if (ctx.knownElementIds.has(proj.id)) {
      ctx.warnings.push(`External delta: duplicate element id "${proj.id}", skipped`);
      continue;
    }
    if (!isValidNodeScType(proj.scType)) {
      ctx.warnings.push(`External delta node "${proj.id}": invalid scType 0x${proj.scType.toString(16)}, skipped`);
      continue;
    }
    const validAddr = sanitizeScAddr(proj.id, proj.scAddr, ctx.warnings);
    ctx.addrTracker.claimForCreated(proj.id, validAddr, ctx.commands);
    const parentId = resolveParentId(
      proj.parentId,
      ctx.projectionIdToLocalId,
      ctx.validContours,
      proj.id,
      ctx.warnings,
    );
    const node = buildNode(
      ctx.doc,
      {
        scType: proj.scType,
        systemIdtf: proj.systemIdtf,
        mainIdtfs: sanitizeMainIdtfs(proj.id, proj.mainIdtfs, ctx.warnings),
        parentId,
        ...(proj.content !== undefined ? { content: proj.content } : {}),
      },
      proj.id,
    );
    if (validAddr !== undefined) node.scAddr = validAddr;
    ctx.commands.push(new AddElementCommand(node));
    ctx.createdIds.push(node.id);
    ctx.knownElementIds.add(node.id);
    ctx.effectiveParentById.set(node.id, parentId);

    // Materialize extra contours from `memberContourIds` as `visualAliasOfId` clones so Pull -> Apply -> Push is lossless (C13).
    for (const extraCid of collectDesiredExtraContours(node.id, parentId, proj, ctx)) {
      emitVisualAliasInContour(node.id, proj.scType, proj, extraCid, ctx);
    }
  }
}

/** Plans `AddElementCommand`s for newly created pairs iteratively so pair-on-pair chains resolve cleanly. */
export function planCreatedPairs(items: readonly SemanticElementProjection[], ctx: DeltaCreateContext): void {
  const pending = collectUniqueByKind(items, 'pair', ctx.knownElementIds, ctx.warnings);
  const placed = new Set<string>();

  let progress = true;
  while (progress) {
    progress = false;
    for (const proj of pending) {
      if (placed.has(proj.id) || proj.beginId === undefined || proj.endId === undefined) continue;
      const beginId = mapProjId(proj.beginId, ctx.projectionIdToLocalId);
      const endId = mapProjId(proj.endId, ctx.projectionIdToLocalId);
      if (!ctx.knownElementIds.has(beginId) || !ctx.knownElementIds.has(endId)) continue;
      if (!isValidPairScType(proj.scType)) {
        ctx.warnings.push(`External delta pair "${proj.id}": invalid scType 0x${proj.scType.toString(16)}, skipped`);
        placed.add(proj.id);
        continue;
      }
      const validAddr = sanitizeScAddr(proj.id, proj.scAddr, ctx.warnings);
      ctx.addrTracker.claimForCreated(proj.id, validAddr, ctx.commands);
      const parentId = resolveParentId(
        proj.parentId,
        ctx.projectionIdToLocalId,
        ctx.validContours,
        proj.id,
        ctx.warnings,
      );
      const pair = buildPair(
        ctx.doc,
        {
          scType: proj.scType,
          beginId,
          endId,
          systemIdtf: proj.systemIdtf,
          mainIdtfs: sanitizeMainIdtfs(proj.id, proj.mainIdtfs, ctx.warnings),
          parentId,
        },
        proj.id,
      );
      if (validAddr !== undefined) pair.scAddr = validAddr;
      ctx.commands.push(new AddElementCommand(pair));
      ctx.createdIds.push(pair.id);
      ctx.knownElementIds.add(pair.id);
      ctx.effectiveParentById.set(pair.id, parentId);
      ctx.livePairEndpoints.set(pair.id, { beginId, endId, beginDot: 0, endDot: 0 });
      placed.add(proj.id);
      progress = true;
    }
  }

  for (const proj of pending) {
    if (placed.has(proj.id)) continue;
    ctx.warnings.push(
      `External delta pair "${proj.id}": unresolved endpoints (${proj.beginId ?? '?'} -> ${proj.endId ?? '?'}), skipped`,
    );
  }
}
