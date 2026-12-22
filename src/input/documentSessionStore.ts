/*
 * Headless document session store: owns `ScgDocument`, `CommandHistory`, monotonic
 * document revision counter, bidirectional `ScAddr <-> elementId` index, and Stage 2
 * live-sync entry points (`bindScAddrs`, `applyExternalDelta`) aligned with `ostisBoundary.ts`.
 */

import { ApplyLayoutCommand, type LayoutState } from '../core/commands.ts';
import { NO_PARENT } from '../core/document.ts';
import { CommandHistory, CompositeCommand, type ScgCommand } from '../core/history.ts';
import type { ScgDocument } from '../core/model.ts';
import type { ScAddr, ScMemoryDelta } from '../core/ostisBoundary.ts';
import { isValidScAddr } from './externalDeltaHelpers.ts';
import { planExternalDeltaCommands } from './externalDeltaPlanner.ts';

function addUndirectedEdge(adj: Map<string, Set<string>>, a: string, b: string): void {
  if (a === b) return;
  let la = adj.get(a);
  if (la === undefined) {
    la = new Set<string>();
    adj.set(a, la);
  }
  la.add(b);
  let lb = adj.get(b);
  if (lb === undefined) {
    lb = new Set<string>();
    adj.set(b, lb);
  }
  lb.add(a);
}

function expandConnectedIds(
  seeds: ReadonlySet<string>,
  adj: ReadonlyMap<string, ReadonlySet<string>>,
  out: Set<string>,
): void {
  if (seeds.size === 0) return;
  const visited = new Set<string>(seeds);
  const stack = [...seeds];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    out.add(cur);
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
}

/** Options controlling how incoming Stage 2 external deltas interact with `CommandHistory`. */
export interface ApplyExternalDeltaOptions {
  /**
   * When `true`, pushes the delta onto `CommandHistory` so it participates in local undo/redo.
   * Defaults to `false` so remote `sc-server` events do not overwrite the user's local undo stack.
   */
  readonly recordInHistory?: boolean;
}

/** Outcome summary returned by `DocumentSessionStore.applyExternalDelta`. */
export interface ExternalDeltaResult {
  readonly createdIds: readonly string[];
  readonly updatedIds: readonly string[];
  readonly deletedIds: readonly string[];
  readonly warnings: readonly string[];
  readonly changed: boolean;
  /** `true` when local `CommandHistory` was cleared because the delta overlapped undo/redo entries. */
  readonly historyReset: boolean;
  /** Element ids that triggered `CommandHistory` invalidation (empty when `historyReset` is `false`). */
  readonly historyConflictIds: readonly string[];
}

/**
 * Headless session store owning `ScgDocument`, `CommandHistory`, a monotonic revision counter,
 * a 1-to-1 `ScAddr <-> elementId` index, and Stage 2 live-sync delta application.
 */
export class DocumentSessionStore {
  private doc: ScgDocument;
  private history: CommandHistory;
  private revision = 0;
  private readonly elementIdByScAddr = new Map<ScAddr, string>();
  private readonly scAddrByElementId = new Map<string, ScAddr>();

  constructor(doc: ScgDocument) {
    this.doc = doc;
    this.history = new CommandHistory(doc);
    this.rebuildScAddrIndex();
  }

  getDocument(): ScgDocument {
    return this.doc;
  }

  getHistory(): CommandHistory {
    return this.history;
  }

  /** Monotonic revision incremented on every document load, command, undo/redo, or external delta. */
  getRevision(): number {
    return this.revision;
  }

  /** Replaces the active document and resets `CommandHistory` and the `ScAddr` index. */
  loadDocument(doc: ScgDocument): void {
    this.doc = doc;
    this.history = new CommandHistory(doc);
    this.rebuildScAddrIndex();
    this.revision++;
  }

  executeCommand(command: ScgCommand): void {
    this.history.execute(command);
    this.rebuildScAddrIndex();
    this.revision++;
  }

  undo(): boolean {
    const prevOwnerByAddr = new Map<ScAddr, string>(this.elementIdByScAddr);
    if (!this.history.undo()) return false;
    this.reconcileRestoredScAddrs(prevOwnerByAddr);
    this.rebuildScAddrIndex();
    this.revision++;
    return true;
  }

  redo(): boolean {
    const prevOwnerByAddr = new Map<ScAddr, string>(this.elementIdByScAddr);
    if (!this.history.redo()) return false;
    this.reconcileRestoredScAddrs(prevOwnerByAddr);
    this.rebuildScAddrIndex();
    this.revision++;
    return true;
  }

  /* ---------------------------------------------- Stage 2 ScAddr index */

  getElementIdByScAddr(addr: ScAddr): string | undefined {
    return this.elementIdByScAddr.get(addr);
  }

  getScAddrByElementId(elementId: string): ScAddr | undefined {
    return this.scAddrByElementId.get(elementId);
  }

  getElementIdsByScAddr(): ReadonlyMap<ScAddr, string> {
    return this.elementIdByScAddr;
  }

  /**
   * Binds `sc-memory` addresses returned by `ScMemorySyncPort` onto local document elements,
   * keeping the bidirectional `ScAddr <-> elementId` index consistent (including swaps and
   * colliding reassignments). Returns the number of elements whose bound `scAddr` changed.
   */
  bindScAddrs(assigned: ReadonlyMap<string, ScAddr>): number {
    const nextOwnerByAddr = new Map<ScAddr, string>(this.elementIdByScAddr);
    const nextAddrByElement = new Map<string, ScAddr>(this.scAddrByElementId);

    for (const [elementId, addr] of assigned) {
      const el = this.doc.elements.get(elementId);
      if (el === undefined || el.kind === 'bus' || !isValidScAddr(addr)) continue;
      const oldAddr = nextAddrByElement.get(elementId);
      if (oldAddr === addr) continue;
      if (oldAddr !== undefined && nextOwnerByAddr.get(oldAddr) === elementId) {
        nextOwnerByAddr.delete(oldAddr);
      }
      const prevOwnerId = nextOwnerByAddr.get(addr);
      if (prevOwnerId !== undefined && prevOwnerId !== elementId) {
        nextAddrByElement.delete(prevOwnerId);
      }
      nextAddrByElement.set(elementId, addr);
      nextOwnerByAddr.set(addr, elementId);
    }

    let boundCount = 0;
    let mutated = false;
    for (const el of this.doc.elements.values()) {
      const nextAddr = nextAddrByElement.get(el.id);
      if (el.scAddr === nextAddr) continue;
      mutated = true;
      if (nextAddr === undefined) {
        delete el.scAddr;
      } else {
        el.scAddr = nextAddr;
        boundCount++;
      }
    }

    if (mutated) {
      this.rebuildScAddrIndex();
      this.revision++;
    }
    return boundCount;
  }

  /**
   * Clears `sc-memory` address bindings on the specified elements, or on every bound element in the
   * document when `elementIds` is omitted (e.g. on disconnect or `sc-server` restart).
   * Returns the number of elements whose `scAddr` was cleared.
   */
  unbindScAddrs(elementIds?: Iterable<string>): number {
    let unboundCount = 0;
    if (elementIds === undefined) {
      for (const el of this.doc.elements.values()) {
        if (el.scAddr === undefined) continue;
        delete el.scAddr;
        unboundCount++;
      }
    } else {
      for (const id of elementIds) {
        const el = this.doc.elements.get(id);
        if (el === undefined || el.scAddr === undefined) continue;
        delete el.scAddr;
        unboundCount++;
      }
    }

    if (unboundCount > 0) {
      this.rebuildScAddrIndex();
      this.revision++;
    }
    return unboundCount;
  }

  /**
   * Applies a layout snapshot (e.g. from Stage 2 incremental layout for newly arrived remote elements)
   * without recording an entry in `CommandHistory`, bumping `revision` so `GeometryCache` refreshes.
   */
  applyExternalLayout(state: LayoutState): boolean {
    if (
      state.nodePositions.size === 0 &&
      state.pairShapes.size === 0 &&
      state.busPoints.size === 0 &&
      state.contourPoints.size === 0
    ) {
      return false;
    }
    new ApplyLayoutCommand(state).execute(this.doc);
    this.revision++;
    return true;
  }

  /**
   * Applies an incoming Stage 2 `ScMemoryDelta` (from `ScEvent` subscriptions or server sync)
   * atomically via core `ScgCommand`s, keeping `revision` and the `ScAddr` index in sync.
   * When `recordInHistory` is `false` (default), safely invalidates local `CommandHistory` if any
   * pending undo/redo command overlaps elements touched by the delta so `Ctrl+Z` never throws.
   */
  applyExternalDelta(delta: ScMemoryDelta, options: ApplyExternalDeltaOptions = {}): ExternalDeltaResult {
    const planned = planExternalDeltaCommands(this.doc, this.elementIdByScAddr, delta);
    if (planned.commands.length === 0) {
      return {
        createdIds: planned.createdIds,
        updatedIds: planned.updatedIds,
        deletedIds: planned.deletedIds,
        warnings: planned.warnings,
        changed: false,
        historyReset: false,
        historyConflictIds: [],
      };
    }

    const composite = new CompositeCommand('Apply external sc-memory delta', planned.commands);
    let historyReset = false;
    let historyConflictIds: readonly string[] = [];
    if (options.recordInHistory) {
      this.history.execute(composite);
    } else {
      // Snapshot parentId, scAddr, and pair endpoints on surviving elements so implicit orphan reparenting,
      // ScAddr evictions, and alias-bus pair reconnections are accurately classified as direct mutations
      // without over-invalidating unrelated non-structural commands on referenced endpoints/containers.
      const prevParentById = new Map<string, string>();
      const prevAddrById = new Map<string, ScAddr | undefined>();
      const prevPairEndsById = new Map<string, readonly [string, string]>();
      const contourAdj = new Map<string, Set<string>>();
      const pairAdj = new Map<string, Set<string>>();
      for (const el of this.doc.elements.values()) {
        prevParentById.set(el.id, el.parentId);
        prevAddrById.set(el.id, el.scAddr);
        if (el.kind === 'contour' && el.parentId !== NO_PARENT) {
          addUndirectedEdge(contourAdj, el.id, el.parentId);
        } else if (el.kind === 'pair') {
          prevPairEndsById.set(el.id, [el.beginId, el.endId]);
          if (this.doc.elements.get(el.beginId)?.kind === 'pair') addUndirectedEdge(pairAdj, el.id, el.beginId);
          if (this.doc.elements.get(el.endId)?.kind === 'pair') addUndirectedEdge(pairAdj, el.id, el.endId);
        }
      }
      composite.execute(this.doc);
      const mutatedIds = new Set<string>([...planned.deletedIds, ...planned.updatedIds, ...planned.createdIds]);
      const changedContourHierarchy = new Set<string>();
      const changedPairGraph = new Set<string>();
      for (const el of this.doc.elements.values()) {
        if (el.kind === 'contour' && el.parentId !== NO_PARENT) {
          addUndirectedEdge(contourAdj, el.id, el.parentId);
        } else if (el.kind === 'pair') {
          if (this.doc.elements.get(el.beginId)?.kind === 'pair') addUndirectedEdge(pairAdj, el.id, el.beginId);
          if (this.doc.elements.get(el.endId)?.kind === 'pair') addUndirectedEdge(pairAdj, el.id, el.endId);
        }
        if (prevParentById.has(el.id)) {
          const parentChanged = prevParentById.get(el.id) !== el.parentId;
          if (parentChanged || prevAddrById.get(el.id) !== el.scAddr) {
            mutatedIds.add(el.id);
          }
          if (parentChanged && el.kind === 'contour') {
            changedContourHierarchy.add(el.id);
          }
          if (el.kind === 'pair') {
            const prevEnds = prevPairEndsById.get(el.id);
            if (prevEnds !== undefined && (prevEnds[0] !== el.beginId || prevEnds[1] !== el.endId)) {
              mutatedIds.add(el.id);
              changedPairGraph.add(el.id);
            }
          }
        } else {
          if (el.kind === 'contour' && el.parentId !== NO_PARENT) {
            changedContourHierarchy.add(el.id);
          } else if (
            el.kind === 'pair' &&
            (this.doc.elements.get(el.beginId)?.kind === 'pair' || this.doc.elements.get(el.endId)?.kind === 'pair')
          ) {
            changedPairGraph.add(el.id);
          }
        }
      }
      // Expand structural cycle-bearing components (IN-C2) so multi-hop contour/pair history conflicts cannot form cycles on undo/redo.
      expandConnectedIds(changedContourHierarchy, contourAdj, mutatedIds);
      expandConnectedIds(changedPairGraph, pairAdj, mutatedIds);
      const referencedIds = new Set<string>();
      for (const id of composite.getAffectedElementIds()) {
        if (!mutatedIds.has(id)) referencedIds.add(id);
      }
      const conflict = this.history.invalidateOnConflict(mutatedIds, referencedIds);
      historyReset = conflict.cleared;
      historyConflictIds = conflict.conflictIds;
    }
    this.rebuildScAddrIndex();
    this.revision++;
    return {
      createdIds: planned.createdIds,
      updatedIds: planned.updatedIds,
      deletedIds: planned.deletedIds,
      warnings: planned.warnings,
      changed: true,
      historyReset,
      historyConflictIds,
    };
  }

  /** Strips stale `scAddr` bindings from elements restored by undo/redo if `bindScAddrs` recycled that address (IN-M1). */
  private reconcileRestoredScAddrs(prevOwnerByAddr: ReadonlyMap<ScAddr, string>): void {
    const ownersByAddr = new Map<ScAddr, string[]>();
    for (const el of this.doc.elements.values()) {
      if (el.scAddr === undefined) continue;
      if (!isValidScAddr(el.scAddr)) {
        delete el.scAddr;
        continue;
      }
      let list = ownersByAddr.get(el.scAddr);
      if (list === undefined) {
        list = [];
        ownersByAddr.set(el.scAddr, list);
      }
      list.push(el.id);
    }
    for (const [addr, ids] of ownersByAddr) {
      if (ids.length <= 1) continue;
      const prevOwner = prevOwnerByAddr.get(addr);
      const keeperId = prevOwner !== undefined && ids.includes(prevOwner) ? prevOwner : ids[0]!;
      for (const id of ids) {
        if (id === keeperId) continue;
        const el = this.doc.elements.get(id);
        if (el !== undefined) delete el.scAddr;
      }
    }
  }

  private rebuildScAddrIndex(): void {
    this.elementIdByScAddr.clear();
    this.scAddrByElementId.clear();
    for (const el of this.doc.elements.values()) {
      if (el.scAddr === undefined || !isValidScAddr(el.scAddr)) continue;
      const prevOwner = this.elementIdByScAddr.get(el.scAddr);
      if (prevOwner !== undefined && prevOwner !== el.id) {
        this.scAddrByElementId.delete(prevOwner);
      }
      this.scAddrByElementId.set(el.id, el.scAddr);
      this.elementIdByScAddr.set(el.scAddr, el.id);
    }
  }
}
