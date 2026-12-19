/*
 * Command history engine (undo/redo, composite transactions, coalescing) and deep
 * pure-ES2023 cloning for SCg elements.
 */

import { copyInferredScType, type ScgDocument, type ScgElement } from './model.ts';

/** Reversible atomic or composite mutation operating on an `ScgDocument`. */
export interface ScgCommand {
  readonly label: string;
  execute(doc: ScgDocument): void;
  undo(doc: ScgDocument): void;
  /** Optional coalescing (e.g. continuous drag). Return merged command or null to keep separate. */
  mergeWith?(next: ScgCommand): ScgCommand | null;
  /** Optional element ids referenced by this command (used to detect external-delta undo conflicts). */
  getAffectedElementIds?(): Iterable<string>;
  /**
   * Optional element ids whose existence this command alters (adds on execute / deletes on undo, or vice versa).
   * Used to detect conflicts when external deltas attach new references to locally added/removed elements.
   */
  getStructuralElementIds?(): Iterable<string>;
}

/**
 * Deep-clones an SCg element using pure ES2023 objects so callers and command snapshots
 * never share mutable nested state (`pos`, `points`, `content`, `text`, `mainIdtfs`, `extra`).
 */
export function cloneElement<T extends ScgElement>(element: T): T {
  const base = {
    id: element.id,
    systemIdtf: element.systemIdtf,
    mainIdtfs: { ...element.mainIdtfs },
    parentId: element.parentId,
    shapeColor: element.shapeColor,
    text: { ...element.text },
    ...(element.extra !== undefined ? { extra: { ...element.extra } } : {}),
    ...(element.scAddr !== undefined ? { scAddr: element.scAddr } : {}),
  };

  switch (element.kind) {
    case 'node':
      return {
        ...base,
        kind: 'node',
        scType: element.scType,
        ...copyInferredScType(element),
        ...(element.visualAliasOfId !== undefined ? { visualAliasOfId: element.visualAliasOfId } : {}),
        pos: { ...element.pos },
        content: { ...element.content },
      } as T;
    case 'pair':
      return {
        ...base,
        kind: 'pair',
        scType: element.scType,
        beginId: element.beginId,
        endId: element.endId,
        beginDot: element.beginDot,
        endDot: element.endDot,
        points: element.points.map((point) => ({ ...point })),
      } as T;
    case 'bus':
      return {
        ...base,
        kind: 'bus',
        ownerId: element.ownerId,
        points: element.points.map((point) => ({ ...point })),
      } as T;
    case 'contour':
      return {
        ...base,
        kind: 'contour',
        points: element.points.map((point) => ({ ...point })),
      } as T;
  }
}

/** Executes a sequence of commands as an atomic unit, rolling back on mid-chain failure. */
export class CompositeCommand implements ScgCommand {
  readonly label: string;
  readonly commands: readonly ScgCommand[];

  constructor(label: string, commands: readonly ScgCommand[]) {
    this.label = label;
    this.commands = [...commands];
  }

  execute(doc: ScgDocument): void {
    for (let i = 0; i < this.commands.length; i++) {
      const command = this.commands[i];
      if (command === undefined) continue;
      try {
        command.execute(doc);
      } catch (error) {
        const rollbackErrors: unknown[] = [];
        for (let rollback = i - 1; rollback >= 0; rollback--) {
          try {
            this.commands[rollback]?.undo(doc);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        if (rollbackErrors.length > 0) {
          const primaryMsg = error instanceof Error ? error.message : String(error);
          throw new AggregateError(
            [error, ...rollbackErrors],
            `CompositeCommand "${this.label}" execute failed (${primaryMsg}) and rollback encountered ${rollbackErrors.length} error(s)`,
          );
        }
        throw error;
      }
    }
  }

  undo(doc: ScgDocument): void {
    for (let i = this.commands.length - 1; i >= 0; i--) {
      const command = this.commands[i];
      if (command === undefined) continue;
      try {
        command.undo(doc);
      } catch (error) {
        const compensationErrors: unknown[] = [];
        for (let re = i + 1; re < this.commands.length; re++) {
          try {
            this.commands[re]?.execute(doc);
          } catch (reError) {
            compensationErrors.push(reError);
          }
        }
        if (compensationErrors.length > 0) {
          const primaryMsg = error instanceof Error ? error.message : String(error);
          throw new AggregateError(
            [error, ...compensationErrors],
            `CompositeCommand "${this.label}" undo failed (${primaryMsg}) and rollback encountered ${compensationErrors.length} error(s)`,
          );
        }
        throw error;
      }
    }
  }

  getAffectedElementIds(): Iterable<string> {
    const ids = new Set<string>();
    for (const command of this.commands) {
      if (command.getAffectedElementIds === undefined) continue;
      for (const id of command.getAffectedElementIds()) ids.add(id);
    }
    return ids;
  }

  getStructuralElementIds(): Iterable<string> {
    const ids = new Set<string>();
    for (const command of this.commands) {
      if (command.getStructuralElementIds === undefined) continue;
      for (const id of command.getStructuralElementIds()) ids.add(id);
    }
    return ids;
  }
}

/** Collects affected & structural element ids from a command tree; returns `false` if any leaf command is opaque. */
function collectTrackedCommandIds(command: ScgCommand, affectedOut: Set<string>, structuralOut: Set<string>): boolean {
  if (command instanceof CompositeCommand) {
    let allTracked = true;
    for (const child of command.commands) {
      if (!collectTrackedCommandIds(child, affectedOut, structuralOut)) allTracked = false;
    }
    return allTracked;
  }
  if (command.getAffectedElementIds === undefined) return false;
  for (const id of command.getAffectedElementIds()) affectedOut.add(id);
  if (command.getStructuralElementIds !== undefined) {
    for (const id of command.getStructuralElementIds()) structuralOut.add(id);
  }
  return true;
}

/** Result returned by `CommandHistory.invalidateOnConflict`. */
export interface HistoryConflictResult {
  readonly cleared: boolean;
  readonly conflictIds: readonly string[];
}

/** Configuration options for `CommandHistory`. */
export interface CommandHistoryOptions {
  /** Maximum number of undo steps to retain. Default: 200. Must be >= 1. */
  maxSize?: number;
}

const DEFAULT_MAX_HISTORY = 200;

/** Undo/redo stack over an `ScgDocument` with bounded capacity and command coalescing. */
export class CommandHistory {
  private readonly doc: ScgDocument;
  private readonly maxSize: number;
  private readonly undoStack: ScgCommand[] = [];
  private readonly redoStack: ScgCommand[] = [];

  constructor(doc: ScgDocument, options: CommandHistoryOptions = {}) {
    const maxSize = options.maxSize ?? DEFAULT_MAX_HISTORY;
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      throw new RangeError(`maxSize must be a positive safe integer, got ${maxSize}`);
    }
    this.doc = doc;
    this.maxSize = maxSize;
  }

  execute(command: ScgCommand): void {
    command.execute(this.doc);

    const top = this.undoStack[this.undoStack.length - 1];
    let merged: ScgCommand | null = null;
    if (top?.mergeWith !== undefined) {
      try {
        merged = top.mergeWith(command);
      } catch (mergeError) {
        try {
          command.undo(this.doc);
        } catch (rollbackError) {
          const primaryMsg = mergeError instanceof Error ? mergeError.message : String(mergeError);
          throw new AggregateError(
            [mergeError, rollbackError],
            `Command mergeWith failed (${primaryMsg}) and rollback undo also failed`,
          );
        }
        throw mergeError;
      }
    }

    this.redoStack.length = 0;
    if (merged !== null) {
      this.undoStack[this.undoStack.length - 1] = merged;
    } else {
      this.undoStack.push(command);
      if (this.undoStack.length > this.maxSize) {
        this.undoStack.shift();
      }
    }
  }

  undo(): boolean {
    if (this.undoStack.length === 0) return false;
    const command = this.undoStack[this.undoStack.length - 1]!;
    command.undo(this.doc);
    this.undoStack.pop();
    this.redoStack.push(command);
    return true;
  }

  redo(): boolean {
    if (this.redoStack.length === 0) return false;
    const command = this.redoStack[this.redoStack.length - 1]!;
    command.execute(this.doc);
    this.redoStack.pop();
    this.undoStack.push(command);
    return true;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undoLabel(): string | undefined {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }

  redoLabel(): string | undefined {
    return this.redoStack[this.redoStack.length - 1]?.label;
  }

  get undoCount(): number {
    return this.undoStack.length;
  }

  get redoCount(): number {
    return this.redoStack.length;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }

  /**
   * Clears both undo and redo stacks when any pending command overlaps `mutatedIds` (directly
   * deleted/updated/created/reparented elements), when a structural add/remove command overlaps
   * `referencedIds` (existing elements newly referenced by external creates/reconnections), or
   * when an opaque command without element tracking is present.
   */
  invalidateOnConflict(mutatedIds: ReadonlySet<string>, referencedIds?: ReadonlySet<string>): HistoryConflictResult {
    const hasRefs = referencedIds !== undefined && referencedIds.size > 0;
    if ((mutatedIds.size === 0 && !hasRefs) || (this.undoStack.length === 0 && this.redoStack.length === 0)) {
      return { cleared: false, conflictIds: [] };
    }
    const historyIds = new Set<string>();
    const structuralIds = new Set<string>();
    let hasOpaque = false;
    for (const cmd of this.undoStack) {
      if (!collectTrackedCommandIds(cmd, historyIds, structuralIds)) hasOpaque = true;
    }
    for (const cmd of this.redoStack) {
      if (!collectTrackedCommandIds(cmd, historyIds, structuralIds)) hasOpaque = true;
    }
    const conflictSet = new Set<string>();
    for (const id of mutatedIds) {
      if (historyIds.has(id)) conflictSet.add(id);
    }
    if (referencedIds !== undefined) {
      for (const id of referencedIds) {
        if (structuralIds.has(id)) conflictSet.add(id);
      }
    }
    if (conflictSet.size > 0 || hasOpaque) {
      this.clear();
      return { cleared: true, conflictIds: [...conflictSet] };
    }
    return { cleared: false, conflictIds: [] };
  }
}
