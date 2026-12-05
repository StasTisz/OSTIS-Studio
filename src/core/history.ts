/*
 * Command history engine (undo/redo, composite transactions, coalescing) and deep
 * pure-ES2023 cloning for SCg elements.
 */

import type { ScgDocument, ScgElement } from './model.ts';

export interface ScgCommand {
  readonly label: string;
  execute(doc: ScgDocument): void;
  undo(doc: ScgDocument): void;
  /** Optional coalescing (e.g. continuous drag). Return merged command or null to keep separate. */
  mergeWith?(next: ScgCommand): ScgCommand | null;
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
        ...(element.inferredScType !== undefined ? { inferredScType: element.inferredScType } : {}),
        ...(element.visualAliasOfId !== undefined ? { visualAliasOfId: element.visualAliasOfId } : {}),
        pos: { ...element.pos },
        content: { ...element.content },
        idtfPos: element.idtfPos,
      } as T;
    case 'pair':
      return {
        ...base,
        kind: 'pair',
        scType: element.scType,
        ...(element.legacyTemporalFuzzy ? { legacyTemporalFuzzy: true } : {}),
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
        for (let rollback = i - 1; rollback >= 0; rollback--) {
          this.commands[rollback]?.undo(doc);
        }
        throw error;
      }
    }
  }

  undo(doc: ScgDocument): void {
    for (let i = this.commands.length - 1; i >= 0; i--) {
      this.commands[i]?.undo(doc);
    }
  }
}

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
    this.redoStack.length = 0;

    const top = this.undoStack[this.undoStack.length - 1];
    const merged = top?.mergeWith?.(command) ?? null;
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
    const command = this.undoStack.pop();
    if (command === undefined) return false;
    command.undo(this.doc);
    this.redoStack.push(command);
    return true;
  }

  redo(): boolean {
    const command = this.redoStack.pop();
    if (command === undefined) return false;
    command.execute(this.doc);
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
}
