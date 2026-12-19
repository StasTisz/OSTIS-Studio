/*
 * Visual alias (`visualAliasOfId`) reconciliation helpers for Stage 2 external deltas:
 * materializes extra `memberContourIds` clones, allocates collision-free alias IDs,
 * and removes obsolete/chained clones while reattaching live pairs (including Phase-2 pairs).
 */

import {
  AddElementCommand,
  ReconnectPairCommand,
  RemoveElementCommand,
  SetNodeTypeCommand,
  SetSystemIdtfCommand,
  buildNode,
} from '../core/commands.ts';
import { NO_PARENT } from '../core/document.ts';
import type { ScgDocument, ScgNode } from '../core/model.ts';
import type { SemanticElementProjection } from '../core/ostisBoundary.ts';
import { isValidNodeScType } from '../core/types.ts';
import type { DeltaCreateContext } from './externalDeltaCreate.ts';

function mapProjIdLocal(id: string, projectionIdToLocalId: ReadonlyMap<string, string>): string {
  return projectionIdToLocalId.get(id) ?? id;
}

function allocateUniqueAliasId(
  ownerId: string,
  contourId: string,
  knownElementIds: ReadonlySet<string>,
  removedIds: ReadonlySet<string>,
  allDeletedIds: ReadonlySet<string>,
  reservedCreateIds: ReadonlySet<string>,
): string {
  const isTaken = (id: string): boolean =>
    knownElementIds.has(id) || removedIds.has(id) || allDeletedIds.has(id) || reservedCreateIds.has(id);
  const base = `${ownerId}__alias_${contourId}`;
  if (!isTaken(base)) return base;
  let suffix = 2;
  while (isTaken(`${base}_${suffix}`)) suffix++;
  return `${base}_${suffix}`;
}

/** Resolves the extra contour IDs (excluding `primaryParentId`) that need visual alias clones. */
export function collectDesiredExtraContours(
  ownerId: string,
  primaryParentId: string,
  proj: SemanticElementProjection,
  ctx: DeltaCreateContext,
): Set<string> {
  const extra = new Set<string>();
  if (proj.memberContourIds === undefined) return extra;
  for (const rawCid of proj.memberContourIds) {
    if (rawCid === NO_PARENT) continue;
    const cid = mapProjIdLocal(rawCid, ctx.projectionIdToLocalId);
    if (cid !== NO_PARENT && cid !== ownerId && cid !== primaryParentId && ctx.validContours.has(cid)) {
      extra.add(cid);
    }
  }
  return extra;
}

/** Emits a `visualAliasOfId` clone node inside `contourId` using a validated OSTIS 0.10 node `scType`. */
export function emitVisualAliasInContour(
  ownerId: string,
  validScType: number,
  proj: SemanticElementProjection,
  contourId: string,
  ctx: DeltaCreateContext,
): void {
  const aliasId = allocateUniqueAliasId(
    ownerId,
    contourId,
    ctx.knownElementIds,
    ctx.removedInPhase3,
    ctx.allDeletedIds,
    ctx.reservedCreateIds,
  );
  const aliasNode = buildNode(
    ctx.doc,
    {
      scType: validScType,
      systemIdtf: proj.systemIdtf,
      mainIdtfs: {},
      parentId: contourId,
      visualAliasOfId: ownerId,
      ...(proj.content !== undefined ? { content: proj.content } : {}),
    },
    aliasId,
  );
  ctx.commands.push(new AddElementCommand(aliasNode));
  ctx.createdIds.push(aliasNode.id);
  ctx.knownElementIds.add(aliasNode.id);
  ctx.effectiveParentById.set(aliasNode.id, contourId);
}

function isVisualAliasOf(doc: ScgDocument, node: ScgNode, targetId: string): boolean {
  const seen = new Set<string>([node.id]);
  let cur = node.visualAliasOfId;
  while (cur !== undefined) {
    if (cur === targetId) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    const next = doc.elements.get(cur);
    if (next?.kind !== 'node') return false;
    cur = next.visualAliasOfId;
  }
  return false;
}

function aliasChainTouchesAny(doc: ScgDocument, node: ScgNode, ids: ReadonlySet<string>): boolean {
  const seen = new Set<string>([node.id]);
  let cur = node.visualAliasOfId;
  while (cur !== undefined) {
    if (ids.has(cur)) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    const next = doc.elements.get(cur);
    if (next?.kind !== 'node') return false;
    cur = next.visualAliasOfId;
  }
  return false;
}

function removeObsoleteAliasClone(
  doc: ScgDocument,
  clone: ScgNode,
  targetId: string,
  ctx: DeltaCreateContext,
  allDeletedIds: ReadonlySet<string>,
): void {
  const cloneBusIds = new Set<string>();
  for (const el of doc.elements.values()) {
    if (allDeletedIds.has(el.id) || ctx.removedInPhase3.has(el.id)) continue;
    if (el.kind === 'bus' && el.ownerId === clone.id) {
      cloneBusIds.add(el.id);
    }
  }
  for (const [pairId, ep] of ctx.livePairEndpoints) {
    if (allDeletedIds.has(pairId) || ctx.removedInPhase3.has(pairId)) continue;
    const beginMatches = ep.beginId === clone.id || cloneBusIds.has(ep.beginId);
    const endMatches = ep.endId === clone.id || cloneBusIds.has(ep.endId);
    if (beginMatches || endMatches) {
      ctx.commands.push(
        new ReconnectPairCommand(pairId, {
          ...(beginMatches ? { beginId: targetId, ...(ep.beginDot !== 0 ? { beginDot: 0 } : {}) } : {}),
          ...(endMatches ? { endId: targetId, ...(ep.endDot !== 0 ? { endDot: 0 } : {}) } : {}),
        }),
      );
      ctx.livePairEndpoints.set(pairId, {
        beginId: beginMatches ? targetId : ep.beginId,
        endId: endMatches ? targetId : ep.endId,
        beginDot: beginMatches ? 0 : ep.beginDot,
        endDot: endMatches ? 0 : ep.endDot,
      });
    }
  }
  for (const busId of cloneBusIds) {
    ctx.commands.push(new RemoveElementCommand(busId));
    ctx.removedInPhase3.add(busId);
    ctx.replacedInPhase3.set(busId, targetId);
    ctx.knownElementIds.delete(busId);
  }
  ctx.commands.push(new RemoveElementCommand(clone.id));
  ctx.removedInPhase3.add(clone.id);
  ctx.replacedInPhase3.set(clone.id, targetId);
  ctx.knownElementIds.delete(clone.id);
}

/** Reconciles `visualAliasOfId` clones in extra contours for an updated canonical node (`memberContourIds`). */
export function reconcileMemberContourAliasesForUpdatedNode(
  doc: ScgDocument,
  target: ScgNode,
  proj: SemanticElementProjection,
  nextParentId: string,
  ctx: DeltaCreateContext,
  allDeletedIds: ReadonlySet<string>,
): void {
  const desiredExtra = collectDesiredExtraContours(target.id, nextParentId, proj, ctx);
  const existingByContour = new Map<string, ScgNode[]>();
  const allCandidateClones: ScgNode[] = [];

  for (const el of doc.elements.values()) {
    if (
      el.kind !== 'node' ||
      el.visualAliasOfId === undefined ||
      allDeletedIds.has(el.id) ||
      ctx.removedInPhase3.has(el.id)
    ) {
      continue;
    }
    if (!isVisualAliasOf(doc, el, target.id)) continue;
    allCandidateClones.push(el);
    const effParent = ctx.effectiveParentById.get(el.id) ?? el.parentId;
    if (effParent === NO_PARENT) continue;
    let list = existingByContour.get(effParent);
    if (list === undefined) {
      list = [];
      existingByContour.set(effParent, list);
    }
    list.push(el);
  }

  // First determine all obsolete clones in removed contours (and in `nextParentId`, where the canonical
  // node itself now resides — IN-m1), then close transitively over ALL chained clones including root clones (IN-C11).
  const obsoleteCloneIds = new Set<string>();
  const obsoleteClones: ScgNode[] = [];
  for (const [cid, clones] of existingByContour) {
    if (desiredExtra.has(cid)) continue;
    for (const clone of clones) {
      obsoleteCloneIds.add(clone.id);
      obsoleteClones.push(clone);
    }
  }
  if (obsoleteCloneIds.size > 0) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const clone of allCandidateClones) {
        if (obsoleteCloneIds.has(clone.id)) continue;
        if (aliasChainTouchesAny(doc, clone, obsoleteCloneIds)) {
          obsoleteCloneIds.add(clone.id);
          obsoleteClones.push(clone);
          grew = true;
        }
      }
    }
  }

  for (const clone of obsoleteClones) {
    removeObsoleteAliasClone(doc, clone, target.id, ctx, allDeletedIds);
  }

  const validAliasScType = isValidNodeScType(proj.scType) ? proj.scType : target.scType;
  for (const cid of desiredExtra) {
    const survivingClones = (existingByContour.get(cid) ?? []).filter((c) => !obsoleteCloneIds.has(c.id));
    if (survivingClones.length === 0) {
      emitVisualAliasInContour(target.id, validAliasScType, proj, cid, ctx);
    } else {
      for (const clone of survivingClones) {
        if (isValidNodeScType(proj.scType) && clone.scType !== proj.scType) {
          ctx.commands.push(new SetNodeTypeCommand(clone.id, proj.scType));
        }
        if (clone.systemIdtf !== proj.systemIdtf) {
          ctx.commands.push(new SetSystemIdtfCommand(clone.id, proj.systemIdtf));
        }
      }
    }
  }
}
