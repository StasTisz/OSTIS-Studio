/*
 * Pure command planner translating an incoming Stage 2 `ScMemoryDelta` into an atomic list
 * of core `ScgCommand`s without mutating the document directly.
 * Coordinates 4 phases: pre-delete replaced IDs -> create (contours/nodes/pairs) ->
 * update (properties + cycle-safe contour hierarchy) -> post-update cascade delete.
 */

import {
  ReconnectPairCommand,
  SetContentCommand,
  SetMainIdtfCommand,
  SetNodeTypeCommand,
  SetPairTypeCommand,
  SetParentCommand,
  SetSystemIdtfCommand,
} from '../core/commands.ts';
import { NO_PARENT } from '../core/document.ts';
import type { ScgCommand } from '../core/history.ts';
import { isValidSystemIdtf, type ScgContent, type ScgDocument, type ScgElement } from '../core/model.ts';
import type { ScAddr, ScMemoryDelta, SemanticElementProjection } from '../core/ostisBoundary.ts';
import { isValidNodeScType, isValidPairScType, syncNodeLinkBit } from '../core/types.ts';
import {
  mapProjId,
  planCreatedContours,
  planCreatedNodes,
  planCreatedPairs,
  resolveParentId,
  type DeltaCreateContext,
} from './externalDeltaCreate.ts';
import {
  ScAddrClaimTracker,
  appendDeleteCommands,
  computeCascadeDeleteSet,
  computeNodeAndBusDeleteSet,
  planContourParentCommands,
  resolveSemanticEndpointId,
  resolveTargetByIdOrAddr,
  type PlannedPairEndpoints,
} from './externalDeltaHelpers.ts';

/** Planned atomic command batch and diagnostics produced from an incoming `ScMemoryDelta`. */
export interface PlannedExternalDelta {
  readonly commands: readonly ScgCommand[];
  readonly createdIds: readonly string[];
  readonly updatedIds: readonly string[];
  readonly deletedIds: readonly string[];
  readonly warnings: readonly string[];
}

interface UpdateEntry {
  readonly target: ScgElement;
  readonly proj: SemanticElementProjection;
}

function contentEqual(a: ScgContent, b: ScgContent): boolean {
  return (
    a.kind === b.kind &&
    a.mimeType === b.mimeType &&
    a.fileName === b.fileName &&
    a.visible === b.visible &&
    a.data === b.data
  );
}

/**
 * Resolves whether a pair's endpoint needs reconnecting: preserves existing `ScgBus` and
 * `visualAliasOfId` attachments when the endpoint is surviving and semantically unchanged.
 */
function resolveDesiredPairEndpoint(
  doc: ScgDocument,
  rawCurrentId: string,
  incomingId: string | undefined,
  projectionIdToLocalId: ReadonlyMap<string, string>,
  deletedIds: ReadonlySet<string>,
  knownElementIds: ReadonlySet<string>,
): { readonly reconnectTo?: string; readonly missingTarget?: boolean } {
  if (incomingId === undefined) return {};
  const mappedIncoming = mapProjId(incomingId, projectionIdToLocalId);
  if (!deletedIds.has(rawCurrentId) && resolveSemanticEndpointId(doc, rawCurrentId) === mappedIncoming) {
    return {};
  }
  if (!knownElementIds.has(mappedIncoming)) return { missingTarget: true };
  return { reconnectTo: mappedIncoming };
}

function planElementUpdate(
  doc: ScgDocument,
  target: ScgElement,
  proj: SemanticElementProjection,
  currentParentId: string,
  ctx: DeltaCreateContext,
  finalDeleteSet: ReadonlySet<string>,
): void {
  if (proj.systemIdtf !== target.systemIdtf) {
    ctx.commands.push(new SetSystemIdtfCommand(target.id, proj.systemIdtf));
  }

  const allLangs = new Set<string>([...Object.keys(target.mainIdtfs), ...Object.keys(proj.mainIdtfs)]);
  for (const lang of allLangs) {
    const prevVal = target.mainIdtfs[lang] ?? '';
    const nextVal = proj.mainIdtfs[lang] ?? '';
    if (prevVal === nextVal) continue;
    if (!isValidSystemIdtf(lang)) {
      ctx.warnings.push(`External delta "${target.id}": skipped invalid language idtf "${lang}"`);
      continue;
    }
    ctx.commands.push(new SetMainIdtfCommand(target.id, lang, nextVal));
  }

  // Contour parent moves are validated and ordered separately in `planContourParentCommands`.
  if (target.kind !== 'contour') {
    const nextParentId = resolveParentId(
      proj.parentId,
      ctx.projectionIdToLocalId,
      ctx.validContours,
      target.id,
      ctx.warnings,
    );
    ctx.effectiveParentById.set(target.id, nextParentId);
    if (nextParentId !== currentParentId) {
      ctx.commands.push(new SetParentCommand(target.id, nextParentId));
    }
  }

  ctx.addrTracker.claimForUpdated(target.id, proj.scAddr, ctx.commands);

  if (target.kind === 'node') {
    // Run `SetContentCommand` before `SetNodeTypeCommand` so `syncNodeLinkBit` never overrides `proj.scType`.
    const contentChanged = proj.content !== undefined && !contentEqual(target.content, proj.content);
    let expectedScType = target.scType;
    if (contentChanged) {
      ctx.commands.push(new SetContentCommand(target.id, proj.content!));
      expectedScType = syncNodeLinkBit(target.scType, proj.content!.kind !== 'empty', true);
    }
    if (proj.scType !== expectedScType) {
      if (isValidNodeScType(proj.scType)) ctx.commands.push(new SetNodeTypeCommand(target.id, proj.scType));
      else
        ctx.warnings.push(`External delta node "${target.id}": ignored invalid scType 0x${proj.scType.toString(16)}`);
    }
  } else if (target.kind === 'pair') {
    if (proj.scType !== target.scType) {
      if (isValidPairScType(proj.scType)) ctx.commands.push(new SetPairTypeCommand(target.id, proj.scType));
      else
        ctx.warnings.push(`External delta pair "${target.id}": ignored invalid scType 0x${proj.scType.toString(16)}`);
    }
    const beginPlan = resolveDesiredPairEndpoint(
      doc,
      target.beginId,
      proj.beginId,
      ctx.projectionIdToLocalId,
      finalDeleteSet,
      ctx.knownElementIds,
    );
    const endPlan = resolveDesiredPairEndpoint(
      doc,
      target.endId,
      proj.endId,
      ctx.projectionIdToLocalId,
      finalDeleteSet,
      ctx.knownElementIds,
    );
    if (beginPlan.missingTarget || endPlan.missingTarget) {
      ctx.warnings.push(`External delta pair "${target.id}": skipped reconnect to missing endpoint`);
    } else if (beginPlan.reconnectTo !== undefined || endPlan.reconnectTo !== undefined) {
      ctx.commands.push(
        new ReconnectPairCommand(target.id, {
          ...(beginPlan.reconnectTo !== undefined ? { beginId: beginPlan.reconnectTo } : {}),
          ...(endPlan.reconnectTo !== undefined ? { endId: endPlan.reconnectTo } : {}),
        }),
      );
    }
  }
}

function buildPlannedPairEndpoints(
  doc: ScgDocument,
  entries: Iterable<UpdateEntry>,
  projectionIdToLocalId: ReadonlyMap<string, string>,
  staticDeletes: ReadonlySet<string>,
  potentialCreatedIds: ReadonlySet<string>,
): Map<string, PlannedPairEndpoints> {
  const planned = new Map<string, PlannedPairEndpoints>();
  for (const { target, proj } of entries) {
    if (target.kind !== 'pair') continue;
    const mapEnd = (raw: string, incoming: string | undefined): string => {
      if (incoming === undefined) return raw;
      const mapped = mapProjId(incoming, projectionIdToLocalId);
      if (!staticDeletes.has(raw) && resolveSemanticEndpointId(doc, raw) === mapped) return raw;
      const targetExists = (doc.elements.has(mapped) && !staticDeletes.has(mapped)) || potentialCreatedIds.has(mapped);
      return targetExists ? mapped : raw;
    };
    planned.set(target.id, {
      beginId: mapEnd(target.beginId, proj.beginId),
      endId: mapEnd(target.endId, proj.endId),
    });
  }
  return planned;
}

function isCreatableProjection(proj: SemanticElementProjection): boolean {
  if (proj.id.length === 0 || proj.id === NO_PARENT) return false;
  if (proj.kind === 'node') return isValidNodeScType(proj.scType);
  if (proj.kind === 'pair') return isValidPairScType(proj.scType);
  return true;
}

function classifyDeltaItems(
  doc: ScgDocument,
  elementIdByScAddr: ReadonlyMap<ScAddr, string>,
  delta: ScMemoryDelta,
  warnings: string[],
): {
  readonly preDeleteSet: Set<string>;
  readonly finalDeleteSet: Set<string>;
  readonly allDeletedIds: Set<string>;
  readonly toCreate: SemanticElementProjection[];
  readonly updateMap: Map<string, UpdateEntry>;
  readonly projectionIdToLocalId: Map<string, string>;
} {
  const explicitDeleteIds = new Set<string>();
  for (const id of delta.deletedIds) {
    if (doc.elements.has(id)) explicitDeleteIds.add(id);
  }
  const staticExplicitDeletes = computeNodeAndBusDeleteSet(doc, explicitDeleteIds);

  // Preliminary pass over `delta.updated` so pair reconnections rescue pairs from cascade-delete
  // before we decide whether a `delta.created` item is recycling a doomed element's `scAddr`.
  const candidateCreatedIds = new Set<string>(delta.created.filter((p) => isCreatableProjection(p)).map((p) => p.id));
  const prelimProjToLocal = new Map<string, string>();
  const prelimUpdates: UpdateEntry[] = [];
  for (const proj of delta.updated) {
    const existing = resolveTargetByIdOrAddr(doc, elementIdByScAddr, proj.id, proj.scAddr);
    if (existing === undefined || staticExplicitDeletes.has(existing.id) || existing.kind !== proj.kind) continue;
    if (proj.id !== existing.id) prelimProjToLocal.set(proj.id, existing.id);
    prelimUpdates.push({ target: existing, proj });
  }
  const prelimPairEndpoints = buildPlannedPairEndpoints(
    doc,
    prelimUpdates,
    prelimProjToLocal,
    staticExplicitDeletes,
    candidateCreatedIds,
  );
  const prelimCascadeDeletes = computeCascadeDeleteSet(doc, explicitDeleteIds, prelimPairEndpoints);

  const recreatedIds = new Set<string>();
  const projectionIdToLocalId = new Map<string, string>();
  const toCreate: SemanticElementProjection[] = [];
  const updateMap = new Map<string, UpdateEntry>();
  const registerUpdate = (target: ScgElement, proj: SemanticElementProjection): void => {
    if (target.kind !== proj.kind) {
      warnings.push(
        `External delta "${proj.id}": kind mismatch (local "${target.kind}" vs incoming "${proj.kind}"), skipped`,
      );
      return;
    }
    if (proj.id !== target.id) projectionIdToLocalId.set(proj.id, target.id);
    updateMap.set(target.id, { target, proj });
  };

  for (const proj of delta.created) {
    if (prelimCascadeDeletes.has(proj.id)) {
      recreatedIds.add(proj.id);
      toCreate.push(proj);
      continue;
    }
    const existing = resolveTargetByIdOrAddr(doc, elementIdByScAddr, proj.id, proj.scAddr);
    if (existing !== undefined && !prelimCascadeDeletes.has(existing.id)) {
      registerUpdate(existing, proj);
    } else {
      toCreate.push(proj);
    }
  }
  for (const proj of delta.updated) {
    const existing = resolveTargetByIdOrAddr(doc, elementIdByScAddr, proj.id, proj.scAddr);
    if (existing === undefined) {
      warnings.push(`External delta update skipped: element "${proj.id}" not found`);
    } else if (!staticExplicitDeletes.has(existing.id)) {
      registerUpdate(existing, proj);
    }
  }

  const potentialCreatedIds = new Set<string>(toCreate.filter((p) => isCreatableProjection(p)).map((p) => p.id));
  const plannedPairEndpoints = buildPlannedPairEndpoints(
    doc,
    updateMap.values(),
    projectionIdToLocalId,
    staticExplicitDeletes,
    potentialCreatedIds,
  );

  const preDeleteSet = computeCascadeDeleteSet(doc, recreatedIds, plannedPairEndpoints);
  const deferredDeleteSeeds = new Set<string>();
  for (const id of explicitDeleteIds) {
    if (!preDeleteSet.has(id)) deferredDeleteSeeds.add(id);
  }
  const rawFinalDeleteSet = computeCascadeDeleteSet(doc, deferredDeleteSeeds, plannedPairEndpoints);
  const finalDeleteSet = new Set<string>();
  for (const id of rawFinalDeleteSet) {
    if (!preDeleteSet.has(id)) finalDeleteSet.add(id);
  }
  const allDeletedIds = new Set<string>([...preDeleteSet, ...finalDeleteSet]);
  return { preDeleteSet, finalDeleteSet, allDeletedIds, toCreate, updateMap, projectionIdToLocalId };
}

/**
 * Plans the atomic command sequence required to apply an external Stage 2 `ScMemoryDelta`
 * onto `doc` without mutating `doc`.
 */
export function planExternalDeltaCommands(
  doc: ScgDocument,
  elementIdByScAddr: ReadonlyMap<ScAddr, string>,
  delta: ScMemoryDelta,
): PlannedExternalDelta {
  const warnings: string[] = [];
  const commands: ScgCommand[] = [];
  const createdIds: string[] = [];
  const { preDeleteSet, finalDeleteSet, allDeletedIds, toCreate, updateMap, projectionIdToLocalId } =
    classifyDeltaItems(doc, elementIdByScAddr, delta, warnings);

  const validContours = new Set<string>();
  const knownElementIds = new Set<string>();
  const effectiveParentById = new Map<string, string>();
  const currentContourParents = new Map<string, string>();
  for (const el of doc.elements.values()) {
    // Contours in `finalDeleteSet` are still live in `doc` during Phase 3, so `currentContourParents`
    // must include them to keep intermediate cycle checks accurate while planning contour moves.
    if (!preDeleteSet.has(el.id) && el.kind === 'contour') {
      currentContourParents.set(el.id, el.parentId);
    }
    if (allDeletedIds.has(el.id)) continue;
    knownElementIds.add(el.id);
    effectiveParentById.set(el.id, el.parentId);
    if (el.kind === 'contour') validContours.add(el.id);
  }

  // 1. Pre-delete replaced IDs (if any) so recreated elements never collide on id.
  const preReparentedTo = new Map<string, string>();
  appendDeleteCommands(doc, preDeleteSet, effectiveParentById, commands, preReparentedTo);
  for (const [id, nextParent] of preReparentedTo) {
    effectiveParentById.set(id, nextParent);
    if (currentContourParents.has(id)) currentContourParents.set(id, nextParent);
  }

  const ctx: DeltaCreateContext = {
    doc,
    knownElementIds,
    validContours,
    projectionIdToLocalId,
    addrTracker: new ScAddrClaimTracker(doc, allDeletedIds),
    currentContourParents,
    effectiveParentById,
    commands,
    createdIds,
    warnings,
  };

  // 2. Create contours, nodes, and pairs in dependency order.
  planCreatedContours(toCreate, ctx);
  planCreatedNodes(toCreate, ctx);
  planCreatedPairs(toCreate, ctx);

  // 3. Apply surviving updates (non-parent properties first, then cycle-safe ordered contour moves).
  const desiredContourMoves = new Map<string, string>();
  const updatedIdSet = new Set<string>();
  for (const { target, proj } of updateMap.values()) {
    if (allDeletedIds.has(target.id)) continue;
    const beforeCount = commands.length;
    const liveParent = effectiveParentById.get(target.id) ?? target.parentId;
    planElementUpdate(doc, target, proj, liveParent, ctx, finalDeleteSet);
    if (target.kind === 'contour') {
      const nextParent = resolveParentId(proj.parentId, projectionIdToLocalId, validContours, target.id, warnings);
      if (nextParent !== liveParent) desiredContourMoves.set(target.id, nextParent);
    }
    if (commands.length > beforeCount) updatedIdSet.add(target.id);
  }
  if (desiredContourMoves.size > 0) {
    const resolvedContourParents = planContourParentCommands(
      currentContourParents,
      desiredContourMoves,
      commands,
      warnings,
    );
    for (const [id, parentId] of resolvedContourParents) effectiveParentById.set(id, parentId);
    for (const id of desiredContourMoves.keys()) {
      if (resolvedContourParents.get(id) !== currentContourParents.get(id)) updatedIdSet.add(id);
    }
  }

  // 4. Final deletes: reparent only remaining orphans whose post-update parent is deleted, then remove.
  const createdIdSet = new Set(createdIds);
  const removedInPhase1 = new Set<string>();
  for (const id of preDeleteSet) {
    if (!createdIdSet.has(id)) removedInPhase1.add(id);
  }
  appendDeleteCommands(doc, finalDeleteSet, effectiveParentById, commands, undefined, removedInPhase1);

  return { commands, createdIds, updatedIds: [...updatedIdSet], deletedIds: [...allDeletedIds], warnings };
}
