/*
 * Pure graph, `ScAddr` uniqueness, cascade-delete, and contour-hierarchy helpers used by
 * `externalDeltaPlanner.ts` when translating incoming Stage 2 `ScMemoryDelta` batches.
 */

import { ReconnectPairCommand, RemoveElementCommand, SetParentCommand } from '../core/commands.ts';
import { NO_PARENT } from '../core/document.ts';
import type { ScgCommand } from '../core/history.ts';
import type { ElementKind, ScgDocument, ScgElement } from '../core/model.ts';
import type { ScAddr } from '../core/ostisBoundary.ts';

const DELETE_ORDER: readonly ElementKind[] = ['pair', 'bus', 'node', 'contour'];
/** Maximum valid uint32 `sc-memory` address (`2^32 - 1`). */
export const MAX_SC_ADDR = 0xffffffff;

/** Returns `true` when `addr` is a valid positive uint32 `sc-memory` address (`1..0xffffffff`). */
export function isValidScAddr(addr: ScAddr | undefined): addr is ScAddr {
  return addr !== undefined && Number.isInteger(addr) && addr >= 1 && addr <= MAX_SC_ADDR;
}

/** Validates an incoming external-delta `scAddr`, emitting a warning and returning `undefined` if invalid. */
export function sanitizeScAddr(elementId: string, addr: ScAddr | undefined, warnings: string[]): ScAddr | undefined {
  if (addr === undefined) return undefined;
  if (!isValidScAddr(addr)) {
    warnings.push(`External delta "${elementId}": ignored invalid scAddr ${String(addr)}`);
    return undefined;
  }
  return addr;
}

/** Undoable command binding or clearing an element's `sc-memory` address. */
export class SetScAddrCommand implements ScgCommand {
  readonly label = 'Bind sc-memory address';
  private readonly id: string;
  private readonly nextAddr: ScAddr | undefined;
  private prevAddr: ScAddr | undefined;

  constructor(id: string, nextAddr: ScAddr | undefined) {
    this.id = id;
    this.nextAddr = nextAddr;
  }

  execute(doc: ScgDocument): void {
    const el = doc.elements.get(this.id);
    if (el === undefined) throw new Error(`Element "${this.id}" does not exist`);
    this.prevAddr = el.scAddr;
    if (this.nextAddr === undefined) delete el.scAddr;
    else el.scAddr = this.nextAddr;
  }

  undo(doc: ScgDocument): void {
    const el = doc.elements.get(this.id);
    if (el === undefined) throw new Error(`Element "${this.id}" does not exist`);
    if (this.prevAddr === undefined) delete el.scAddr;
    else el.scAddr = this.prevAddr;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/**
 * Tracks simulated 1-to-1 `ScAddr <-> elementId` ownership across a planned command batch so
 * reassignments, swaps, and colliding addresses never leave duplicate `scAddr`s in the document.
 */
export class ScAddrClaimTracker {
  private readonly ownerByAddr = new Map<ScAddr, string>();
  private readonly addrByElement = new Map<string, ScAddr>();

  constructor(doc: ScgDocument, excludedIds: ReadonlySet<string>) {
    for (const el of doc.elements.values()) {
      if (excludedIds.has(el.id) || el.scAddr === undefined) continue;
      this.ownerByAddr.set(el.scAddr, el.id);
      this.addrByElement.set(el.id, el.scAddr);
    }
  }

  /** Clears any previous owner of `addr` via `SetScAddrCommand`, then records ownership for a newly created element. */
  claimForCreated(elementId: string, addr: ScAddr | undefined, commands: ScgCommand[]): void {
    if (!isValidScAddr(addr)) return;
    const prevOwner = this.ownerByAddr.get(addr);
    if (prevOwner !== undefined && prevOwner !== elementId) {
      commands.push(new SetScAddrCommand(prevOwner, undefined));
      this.addrByElement.delete(prevOwner);
      this.ownerByAddr.delete(addr);
    }
    this.ownerByAddr.set(addr, elementId);
    this.addrByElement.set(elementId, addr);
  }

  /** Emits `SetScAddrCommand`(s) to assign `addr` to an existing element while evicting any conflicting owner. */
  claimForUpdated(elementId: string, addr: ScAddr | undefined, commands: ScgCommand[]): void {
    if (!isValidScAddr(addr)) return;
    const currentAddr = this.addrByElement.get(elementId);
    if (currentAddr === addr) return;
    if (currentAddr !== undefined && this.ownerByAddr.get(currentAddr) === elementId) {
      this.ownerByAddr.delete(currentAddr);
    }
    const prevOwner = this.ownerByAddr.get(addr);
    if (prevOwner !== undefined && prevOwner !== elementId) {
      commands.push(new SetScAddrCommand(prevOwner, undefined));
      this.addrByElement.delete(prevOwner);
      this.ownerByAddr.delete(addr);
    }
    commands.push(new SetScAddrCommand(elementId, addr));
    this.ownerByAddr.set(addr, elementId);
    this.addrByElement.set(elementId, addr);
  }
}

/** Resolves a raw graphical endpoint id (`ScgBus` or `visualAliasOfId` chain) to its canonical semantic id. */
export function resolveSemanticEndpointId(doc: ScgDocument, rawId: string): string {
  const first = doc.elements.get(rawId);
  const startId = first?.kind === 'bus' ? first.ownerId : rawId;
  const path: string[] = [startId];
  const seen = new Set<string>(path);
  let cur = startId;
  for (;;) {
    const el = doc.elements.get(cur);
    if (el?.kind !== 'node' || el.visualAliasOfId === undefined) return cur;
    const next = doc.elements.get(el.visualAliasOfId);
    if (next?.kind !== 'node') return cur;
    if (seen.has(next.id)) {
      const cycleStart = path.indexOf(next.id);
      let minId = path[cycleStart]!;
      for (let i = cycleStart + 1; i < path.length; i++) {
        if (path[i]! < minId) minId = path[i]!;
      }
      return minId;
    }
    seen.add(next.id);
    path.push(next.id);
    cur = next.id;
  }
}

/** Resolved post-update begin and end element IDs for a pair during cascade-delete planning. */
export interface PlannedPairEndpoints {
  readonly beginId: string;
  readonly endId: string;
}

/**
 * Computes static cascade deletions for nodes, `visualAliasOfId` clones, and owned `bus`es
 * (independent of pair reconnections).
 */
export function computeNodeAndBusDeleteSet(doc: ScgDocument, seedIds: ReadonlySet<string>): Set<string> {
  const deleteSet = new Set<string>();
  for (const id of seedIds) {
    if (doc.elements.has(id)) deleteSet.add(id);
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const el of doc.elements.values()) {
      if (deleteSet.has(el.id)) continue;
      if (el.kind === 'node' && el.visualAliasOfId !== undefined && deleteSet.has(el.visualAliasOfId)) {
        deleteSet.add(el.id);
        grew = true;
      } else if (el.kind === 'bus' && deleteSet.has(el.ownerId)) {
        deleteSet.add(el.id);
        grew = true;
      }
    }
  }
  return deleteSet;
}

/**
 * Computes the complete cascade-delete closure (`visualAliasOfId` clones, owned `bus`es, and
 * `pair`s whose post-update endpoints fall into the delete set).
 */
export function computeCascadeDeleteSet(
  doc: ScgDocument,
  seedIds: ReadonlySet<string>,
  plannedPairEndpoints: ReadonlyMap<string, PlannedPairEndpoints>,
): Set<string> {
  const deleteSet = computeNodeAndBusDeleteSet(doc, seedIds);

  let grew = true;
  while (grew) {
    grew = false;
    for (const el of doc.elements.values()) {
      if (deleteSet.has(el.id) || el.kind !== 'pair') continue;
      const next = plannedPairEndpoints.get(el.id);
      const effBegin = next?.beginId ?? el.beginId;
      const effEnd = next?.endId ?? el.endId;
      if (deleteSet.has(effBegin) || deleteSet.has(effEnd)) {
        deleteSet.add(el.id);
        grew = true;
      }
    }
  }
  return deleteSet;
}

/** Returns true if `ancestorId` is an ancestor of `startId` in `parentById`. */
function isAncestorInMap(ancestorId: string, startId: string, parentById: ReadonlyMap<string, string>): boolean {
  let cur = startId;
  const visited = new Set<string>();
  while (cur !== NO_PARENT && !visited.has(cur)) {
    if (cur === ancestorId) return true;
    visited.add(cur);
    cur = parentById.get(cur) ?? NO_PARENT;
  }
  return false;
}

/**
 * Validates the target contour hierarchy (breaking malformed cycles with warnings) and emits
 * `SetParentCommand`s in an execution order that never trips intermediate cycle checks
 * (supporting valid nesting inversions like `c1 <-> c2`).
 */
export function planContourParentCommands(
  currentContourParents: ReadonlyMap<string, string>,
  desiredMoves: ReadonlyMap<string, string>,
  commands: ScgCommand[],
  warnings: string[],
): Map<string, string> {
  const targetParents = new Map<string, string>(currentContourParents);
  for (const [id, nextParent] of desiredMoves) {
    targetParents.set(id, nextParent);
  }

  // Break any cycle in the target contour forest deterministically by normalizing the back-edge to root.
  for (const [id, nextParent] of desiredMoves) {
    if (nextParent === NO_PARENT) continue;
    if (isAncestorInMap(id, nextParent, targetParents)) {
      warnings.push(`External delta contour "${id}": parent "${nextParent}" would create a cycle, normalized to root`);
      targetParents.set(id, NO_PARENT);
    }
  }

  const liveParents = new Map<string, string>(currentContourParents);
  const pending = new Map<string, string>();
  for (const id of desiredMoves.keys()) {
    const finalParent = targetParents.get(id) ?? NO_PARENT;
    if (liveParents.get(id) !== finalParent) {
      pending.set(id, finalParent);
    }
  }

  while (pending.size > 0) {
    let movedAny = false;
    for (const [id, targetParent] of [...pending]) {
      if (targetParent === NO_PARENT || !isAncestorInMap(id, targetParent, liveParents)) {
        commands.push(new SetParentCommand(id, targetParent));
        liveParents.set(id, targetParent);
        pending.delete(id);
        movedAny = true;
      }
    }
    if (!movedAny) {
      // Defensive cycle breaker for arbitrary multi-contour permutations: temporarily detach one contour to root.
      const firstId = pending.keys().next().value;
      if (firstId === undefined) break;
      commands.push(new SetParentCommand(firstId, NO_PARENT));
      liveParents.set(firstId, NO_PARENT);
    }
  }

  return targetParents;
}

/**
 * Appends orphan reparenting (only for surviving elements whose effective post-update `parentId`
 * still lies inside `deleteSet`) followed by `RemoveElementCommand`s in safe dependency order.
 */
export function appendDeleteCommands(
  doc: ScgDocument,
  deleteSet: ReadonlySet<string>,
  effectiveParentById: ReadonlyMap<string, string>,
  commands: ScgCommand[],
  reparentedTo?: Map<string, string>,
  skipIds?: ReadonlySet<string>,
): void {
  if (deleteSet.size === 0) return;

  const survivingAncestorOf = (parentId: string): string => {
    let cur = parentId;
    const visited = new Set<string>();
    while (cur !== NO_PARENT && (deleteSet.has(cur) || skipIds?.has(cur)) && !visited.has(cur)) {
      visited.add(cur);
      const next = effectiveParentById.get(cur) ?? doc.elements.get(cur)?.parentId;
      if (next === undefined) return NO_PARENT;
      cur = next;
    }
    return deleteSet.has(cur) || skipIds?.has(cur) ? NO_PARENT : cur;
  };

  for (const el of doc.elements.values()) {
    if (deleteSet.has(el.id) || skipIds?.has(el.id)) continue;
    const effParent = effectiveParentById.get(el.id) ?? el.parentId;
    if (deleteSet.has(effParent)) {
      const nextParent = survivingAncestorOf(effParent);
      commands.push(new SetParentCommand(el.id, nextParent));
      reparentedTo?.set(el.id, nextParent);
    }
  }

  for (const kind of DELETE_ORDER) {
    for (const el of doc.elements.values()) {
      if (el.kind === kind && deleteSet.has(el.id) && !skipIds?.has(el.id)) {
        commands.push(new RemoveElementCommand(el.id));
      }
    }
  }
}

/** Desired endpoint reconnection entry for `planPairReconnectCommands`. */
export interface DesiredPairReconnect {
  readonly beginId?: string;
  readonly endId?: string;
  readonly targetBeginId: string;
  readonly targetEndId: string;
}

function pairReachesTarget(
  endpointsByPair: ReadonlyMap<string, PlannedPairEndpoints>,
  startId: string,
  targetPairId: string,
): boolean {
  const stack: string[] = [startId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetPairId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const ep = endpointsByPair.get(cur);
    if (ep !== undefined) {
      stack.push(ep.beginId, ep.endId);
    }
  }
  return false;
}

/**
 * Filters out self-loops and cyclic pair-on-pair reconnections deterministically so cascade-delete
 * planning and Phase-3 reconnection agree on every surviving pair's effective endpoints.
 */
export function filterAcyclicPairReconnects(
  baseEndpoints: ReadonlyMap<string, PlannedPairEndpoints>,
  desiredReconnects: ReadonlyMap<string, PlannedPairEndpoints>,
  warnings?: string[],
): Map<string, PlannedPairEndpoints> {
  const accepted = new Map<string, PlannedPairEndpoints>();
  const targetEndpoints = new Map<string, PlannedPairEndpoints>(baseEndpoints);

  for (const [id, desired] of desiredReconnects) {
    if (desired.beginId === id || desired.endId === id) {
      warnings?.push(`External delta pair "${id}": skipped self-loop reconnect`);
      continue;
    }
    accepted.set(id, desired);
    targetEndpoints.set(id, desired);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of [...accepted.keys()]) {
      const ep = targetEndpoints.get(id);
      if (ep === undefined) continue;
      if (pairReachesTarget(targetEndpoints, ep.beginId, id) || pairReachesTarget(targetEndpoints, ep.endId, id)) {
        warnings?.push(`External delta pair "${id}": skipped reconnect that would create a pair reference cycle`);
        const orig = baseEndpoints.get(id);
        if (orig !== undefined) targetEndpoints.set(id, orig);
        else targetEndpoints.delete(id);
        accepted.delete(id);
        changed = true;
      }
    }
  }

  return accepted;
}

/**
 * Emits `ReconnectPairCommand`s for acyclic pair-on-pair reconnections in a topological order that
 * never trips intermediate cycle checks (supporting valid pair-on-pair swaps like `p1 <-> p2`).
 */
export function planPairReconnectCommands(
  currentPairEndpoints: ReadonlyMap<string, PlannedPairEndpoints>,
  desiredReconnects: ReadonlyMap<string, DesiredPairReconnect>,
  commands: ScgCommand[],
  warnings: string[],
): Set<string> {
  const desiredTargetMap = new Map<string, PlannedPairEndpoints>();
  for (const [id, rec] of desiredReconnects) {
    desiredTargetMap.set(id, { beginId: rec.targetBeginId, endId: rec.targetEndId });
  }
  const accepted = filterAcyclicPairReconnects(currentPairEndpoints, desiredTargetMap, warnings);
  const liveEndpoints = new Map<string, PlannedPairEndpoints>(currentPairEndpoints);
  const pending = new Map<string, DesiredPairReconnect>();
  for (const id of accepted.keys()) {
    const rec = desiredReconnects.get(id);
    if (rec !== undefined) pending.set(id, rec);
  }

  const reconnectedIds = new Set<string>();
  while (pending.size > 0) {
    let movedAny = false;
    for (const [id, rec] of [...pending]) {
      const createsLiveCycle =
        pairReachesTarget(liveEndpoints, rec.targetBeginId, id) ||
        pairReachesTarget(liveEndpoints, rec.targetEndId, id);
      if (!createsLiveCycle) {
        commands.push(
          new ReconnectPairCommand(id, {
            ...(rec.beginId !== undefined ? { beginId: rec.beginId } : {}),
            ...(rec.endId !== undefined ? { endId: rec.endId } : {}),
          }),
        );
        liveEndpoints.set(id, { beginId: rec.targetBeginId, endId: rec.targetEndId });
        pending.delete(id);
        reconnectedIds.add(id);
        movedAny = true;
      }
    }
    if (!movedAny) {
      for (const id of pending.keys()) {
        warnings.push(`External delta pair "${id}": skipped reconnect due to unresolved pair reference cycle`);
      }
      break;
    }
  }
  return reconnectedIds;
}

/** Closes `finalDeleteSet` over any existing pairs whose post-Phase-3 live endpoints are deleted. */
export function closeFinalDeletesForLivePairs(
  doc: ScgDocument,
  livePairEndpoints: ReadonlyMap<string, PlannedPairEndpoints>,
  finalDeleteSet: Set<string>,
  allDeletedIds: Set<string>,
  removedInPhase3: ReadonlySet<string>,
  updatedIdSet: Set<string>,
): void {
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pairId, ep] of livePairEndpoints) {
      if (!doc.elements.has(pairId) || finalDeleteSet.has(pairId) || removedInPhase3.has(pairId)) continue;
      if (
        finalDeleteSet.has(ep.beginId) ||
        finalDeleteSet.has(ep.endId) ||
        removedInPhase3.has(ep.beginId) ||
        removedInPhase3.has(ep.endId)
      ) {
        finalDeleteSet.add(pairId);
        allDeletedIds.add(pairId);
        updatedIdSet.delete(pairId);
        grew = true;
      }
    }
  }
}

/** Finds an existing document element by local `projId`, falling back to its bound `projAddr`. */
export function resolveTargetByIdOrAddr(
  doc: ScgDocument,
  elementIdByScAddr: ReadonlyMap<ScAddr, string>,
  projId: string,
  projAddr: ScAddr | undefined,
): ScgElement | undefined {
  const byId = doc.elements.get(projId);
  if (byId !== undefined) return byId;
  if (isValidScAddr(projAddr)) {
    const mappedId = elementIdByScAddr.get(projAddr);
    if (mappedId !== undefined) return doc.elements.get(mappedId);
  }
  return undefined;
}
