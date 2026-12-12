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
import type { ScAddrClaimTracker } from './externalDeltaHelpers.ts';

const DEFAULT_CONTOUR_POINTS = [
  { x: 0, y: 0 },
  { x: 160, y: 0 },
  { x: 160, y: 100 },
  { x: 0, y: 100 },
] as const;

/** Mutable scratch context threaded through external-delta element creation passes. */
export interface DeltaCreateContext {
  readonly doc: ScgDocument;
  readonly knownElementIds: Set<string>;
  readonly validContours: Set<string>;
  readonly projectionIdToLocalId: ReadonlyMap<string, string>;
  readonly addrTracker: ScAddrClaimTracker;
  readonly currentContourParents: Map<string, string>;
  readonly effectiveParentById: Map<string, string>;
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
    if (!isValidSystemIdtf(lang)) {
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

/** Plans `AddElementCommand`s for newly created contours in parent-before-child topological order. */
export function planCreatedContours(items: readonly SemanticElementProjection[], ctx: DeltaCreateContext): void {
  const pending = collectUniqueByKind(items, 'contour', ctx.knownElementIds, ctx.warnings);
  const placed = new Set<string>();

  const emitContour = (proj: SemanticElementProjection, parentId: string): void => {
    ctx.addrTracker.claimForCreated(proj.id, proj.scAddr, ctx.commands);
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
    if (proj.scAddr !== undefined) contour.scAddr = proj.scAddr;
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
    if (!isValidNodeScType(proj.scType)) {
      ctx.warnings.push(`External delta node "${proj.id}": invalid scType 0x${proj.scType.toString(16)}, skipped`);
      continue;
    }
    ctx.addrTracker.claimForCreated(proj.id, proj.scAddr, ctx.commands);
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
    if (proj.scAddr !== undefined) node.scAddr = proj.scAddr;
    ctx.commands.push(new AddElementCommand(node));
    ctx.createdIds.push(node.id);
    ctx.knownElementIds.add(node.id);
    ctx.effectiveParentById.set(node.id, parentId);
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
      ctx.addrTracker.claimForCreated(proj.id, proj.scAddr, ctx.commands);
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
      if (proj.scAddr !== undefined) pair.scAddr = proj.scAddr;
      ctx.commands.push(new AddElementCommand(pair));
      ctx.createdIds.push(pair.id);
      ctx.knownElementIds.add(pair.id);
      ctx.effectiveParentById.set(pair.id, parentId);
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
