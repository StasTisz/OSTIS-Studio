/*
 * Headless document session store: owns `ScgDocument`, `CommandHistory`, monotonic
 * document revision counter, bidirectional `ScAddr <-> elementId` index, and Stage 2
 * live-sync entry points (`bindScAddrs`, `applyExternalDelta`) aligned with `ostisBoundary.ts`.
 */

import { CommandHistory, CompositeCommand, type ScgCommand } from '../core/history.ts';
import type { ScgDocument } from '../core/model.ts';
import type { ScAddr, ScMemoryDelta } from '../core/ostisBoundary.ts';
import { planExternalDeltaCommands } from './externalDeltaPlanner.ts';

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
    if (!this.history.undo()) return false;
    this.rebuildScAddrIndex();
    this.revision++;
    return true;
  }

  redo(): boolean {
    if (!this.history.redo()) return false;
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
      if (!this.doc.elements.has(elementId)) continue;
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
   * Applies an incoming Stage 2 `ScMemoryDelta` (from `ScEvent` subscriptions or server sync)
   * atomically via core `ScgCommand`s, keeping `revision` and the `ScAddr` index in sync.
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
      };
    }

    const composite = new CompositeCommand('Apply external sc-memory delta', planned.commands);
    if (options.recordInHistory) {
      this.history.execute(composite);
    } else {
      composite.execute(this.doc);
    }
    this.rebuildScAddrIndex();
    this.revision++;
    return {
      createdIds: planned.createdIds,
      updatedIds: planned.updatedIds,
      deletedIds: planned.deletedIds,
      warnings: planned.warnings,
      changed: true,
    };
  }

  private rebuildScAddrIndex(): void {
    this.elementIdByScAddr.clear();
    this.scAddrByElementId.clear();
    for (const el of this.doc.elements.values()) {
      if (el.scAddr === undefined) continue;
      const prevOwner = this.elementIdByScAddr.get(el.scAddr);
      if (prevOwner !== undefined && prevOwner !== el.id) {
        this.scAddrByElementId.delete(prevOwner);
      }
      this.scAddrByElementId.set(el.id, el.scAddr);
      this.elementIdByScAddr.set(el.scAddr, el.id);
    }
  }
}
