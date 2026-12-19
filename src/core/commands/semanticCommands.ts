/*
 * Semantic editing commands: identifiers, OSTIS 0.10 ScType updates, sc-link content, and pair endpoints.
 */

import type { ScgCommand } from '../history.ts';
import {
  clearInferredScType,
  clearLegacyFormatHints,
  isValidSystemIdtf,
  restoreLegacyFormatHints,
  setInferredScType,
  type ScgContent,
  type ScgDocument,
} from '../model.ts';
import { isValidNodeScType, isValidPairScType, syncNodeLinkBit } from '../types.ts';
import { assertValidDot, requireElement, requireNode, requirePair } from './shared.ts';

/** Updates an element's SCs `systemIdtf` with optional coalescing via `mergeKey`. */
export class SetSystemIdtfCommand implements ScgCommand {
  readonly label = 'Edit system identifier';
  private readonly id: string;
  private readonly newSystemIdtf: string;
  private readonly mergeKey?: string;
  private prevSystemIdtf = '';
  private executed = false;

  /** `mergeKey` chains consecutive edits of the same field into one undo step (see `mergeWith`). */
  constructor(id: string, newSystemIdtf: string, mergeKey?: string) {
    this.id = id;
    this.newSystemIdtf = newSystemIdtf;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    this.prevSystemIdtf = element.systemIdtf;
    element.systemIdtf = this.newSystemIdtf;
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed) {
      throw new Error(`SetSystemIdtfCommand for "${this.id}" cannot undo before execute`);
    }
    requireElement(doc, this.id).systemIdtf = this.prevSystemIdtf;
    this.executed = false;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetSystemIdtfCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      // The merged command undoes to the value before the *first* edit of the chain.
      const merged = new SetSystemIdtfCommand(this.id, next.newSystemIdtf, this.mergeKey);
      merged.prevSystemIdtf = this.prevSystemIdtf;
      merged.executed = this.executed && next.executed;
      return merged;
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Sets or removes (when empty) an element's `nrel_main_idtf` entry for a given language id. */
export class SetMainIdtfCommand implements ScgCommand {
  readonly label = 'Edit main identifier';
  private readonly id: string;
  private readonly lang: string;
  private readonly newValue: string;
  private readonly mergeKey?: string;
  private prevValue: string | undefined;
  private executed = false;

  /** `mergeKey` chains consecutive edits of the same language field into one undo step. */
  constructor(id: string, lang: string, newValue: string, mergeKey?: string) {
    if (!isValidSystemIdtf(lang) || lang === '__proto__') {
      throw new Error(`Invalid language system identifier "${lang}"`);
    }
    this.id = id;
    this.lang = lang;
    this.newValue = newValue;
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const element = requireElement(doc, this.id);
    this.prevValue = Object.hasOwn(element.mainIdtfs, this.lang) ? element.mainIdtfs[this.lang] : undefined;
    if (this.newValue === '') {
      delete element.mainIdtfs[this.lang];
    } else {
      element.mainIdtfs[this.lang] = this.newValue;
    }
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed) {
      throw new Error(`SetMainIdtfCommand for "${this.id}" cannot undo before execute`);
    }
    const element = requireElement(doc, this.id);
    if (this.prevValue === undefined) {
      delete element.mainIdtfs[this.lang];
    } else {
      element.mainIdtfs[this.lang] = this.prevValue;
    }
    this.executed = false;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetMainIdtfCommand &&
      next.id === this.id &&
      next.lang === this.lang &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const merged = new SetMainIdtfCommand(this.id, this.lang, next.newValue, this.mergeKey);
      merged.prevValue = this.prevValue;
      merged.executed = this.executed && next.executed;
      return merged;
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/**
 * Changes a node's canonical OSTIS 0.10 `scType` bitmask and clears any heuristic `inferredScType`.
 * Intentionally allows clearing `SC_TYPE_NODE_LINK` while `content` is non-empty (paired with `NodeInspectorSection`).
 */
export class SetNodeTypeCommand implements ScgCommand {
  readonly label = 'Change node type';
  private readonly id: string;
  private readonly newType: number;
  private prevType: number | undefined;
  private prevInferredType: number | undefined;
  private executed = false;

  constructor(id: string, newType: number) {
    if (!isValidNodeScType(newType)) {
      throw new Error(`Invalid node scType: 0x${newType.toString(16)}`);
    }
    this.id = id;
    this.newType = newType;
  }

  execute(doc: ScgDocument): void {
    const node = requireNode(doc, this.id);
    if (this.prevType === undefined) {
      this.prevType = node.scType;
      this.prevInferredType = clearInferredScType(node);
    } else {
      clearInferredScType(node);
    }
    node.scType = this.newType;
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prevType === undefined) {
      throw new Error(`SetNodeTypeCommand for "${this.id}" cannot undo before execute`);
    }
    const node = requireNode(doc, this.id);
    node.scType = this.prevType;
    setInferredScType(node, this.prevInferredType);
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Changes a pair's canonical OSTIS 0.10 `scType` bitmask and clears stale legacy format hints. */
export class SetPairTypeCommand implements ScgCommand {
  readonly label = 'Change pair type';
  private readonly id: string;
  private readonly newType: number;
  private prevType: number | undefined;
  private prevLegacyHints: Record<string, string> | undefined;
  private executed = false;

  constructor(id: string, newType: number) {
    if (!isValidPairScType(newType)) {
      throw new Error(`Invalid pair scType: 0x${newType.toString(16)}`);
    }
    this.id = id;
    this.newType = newType;
  }

  execute(doc: ScgDocument): void {
    const pair = requirePair(doc, this.id);
    if (this.prevType === undefined) {
      this.prevType = pair.scType;
      this.prevLegacyHints = clearLegacyFormatHints(pair);
    } else {
      clearLegacyFormatHints(pair);
    }
    pair.scType = this.newType;
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prevType === undefined) {
      throw new Error(`SetPairTypeCommand for "${this.id}" cannot undo before execute`);
    }
    const pair = requirePair(doc, this.id);
    pair.scType = this.prevType;
    restoreLegacyFormatHints(pair, this.prevLegacyHints);
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Updates a node's `sc-link` content payload and keeps its `SC_TYPE_NODE_LINK` bit and `inferredScType` in sync. */
export class SetContentCommand implements ScgCommand {
  readonly label = 'Change node content';
  private readonly id: string;
  private readonly newContent: ScgContent;
  private readonly mergeKey?: string;
  private prevContent: ScgContent | undefined;
  private prevScType: number | undefined;
  private prevInferredType: number | undefined;
  private nextScType: number | undefined;
  private clearsInferred = false;
  private executed = false;

  /** `mergeKey` chains consecutive edits of the same node content into one undo step. */
  constructor(id: string, newContent: ScgContent, mergeKey?: string) {
    this.id = id;
    this.newContent = { ...newContent };
    if (mergeKey !== undefined) this.mergeKey = mergeKey;
  }

  execute(doc: ScgDocument): void {
    const node = requireNode(doc, this.id);
    if (this.prevContent === undefined) {
      this.prevContent = { ...node.content };
      this.prevScType = node.scType;
      this.prevInferredType = node.inferredScType;
      this.nextScType = syncNodeLinkBit(node.scType, this.newContent.kind !== 'empty', true);
      this.clearsInferred = this.newContent.kind !== 'empty';
    }
    node.content = { ...this.newContent };
    node.scType = this.nextScType ?? syncNodeLinkBit(node.scType, this.newContent.kind !== 'empty', true);
    if (this.clearsInferred) clearInferredScType(node);
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prevContent === undefined || this.prevScType === undefined) {
      throw new Error(`SetContentCommand for "${this.id}" cannot undo before execute`);
    }
    const node = requireNode(doc, this.id);
    node.content = { ...this.prevContent };
    node.scType = this.prevScType;
    setInferredScType(node, this.prevInferredType);
    this.executed = false;
  }

  mergeWith(next: ScgCommand): ScgCommand | null {
    if (
      next instanceof SetContentCommand &&
      next.id === this.id &&
      this.mergeKey !== undefined &&
      next.mergeKey === this.mergeKey
    ) {
      const merged = new SetContentCommand(this.id, next.newContent, this.mergeKey);
      if (this.prevContent !== undefined) merged.prevContent = { ...this.prevContent };
      merged.prevScType = this.prevScType;
      merged.prevInferredType = this.prevInferredType;
      merged.nextScType = next.nextScType;
      merged.clearsInferred = this.clearsInferred || next.clearsInferred;
      merged.executed = this.executed && next.executed;
      return merged;
    }
    return null;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}

/** Partial endpoint update payload for `ReconnectPairCommand`. */
export interface ReconnectPairPatch {
  readonly beginId?: string;
  readonly endId?: string;
  readonly beginDot?: number;
  readonly endDot?: number;
}

/** Reattaches a pair's begin/end element references and/or polyline attachment `dot` offsets. */
export class ReconnectPairCommand implements ScgCommand {
  readonly label = 'Reconnect pair';
  private readonly id: string;
  private readonly patch: ReconnectPairPatch;
  private prev: { beginId: string; endId: string; beginDot: number; endDot: number } | undefined;
  private executed = false;

  constructor(id: string, patch: ReconnectPairPatch) {
    if (patch.beginDot !== undefined) assertValidDot(patch.beginDot, 'ReconnectPairCommand beginDot');
    if (patch.endDot !== undefined) assertValidDot(patch.endDot, 'ReconnectPairCommand endDot');
    this.id = id;
    this.patch = { ...patch };
  }

  execute(doc: ScgDocument): void {
    const pair = requirePair(doc, this.id);
    if (this.patch.beginId !== undefined && !doc.elements.has(this.patch.beginId)) {
      throw new Error(`Begin object "${this.patch.beginId}" does not exist`);
    }
    if (this.patch.endId !== undefined && !doc.elements.has(this.patch.endId)) {
      throw new Error(`End object "${this.patch.endId}" does not exist`);
    }
    const nextBeginId = this.patch.beginId ?? pair.beginId;
    const nextEndId = this.patch.endId ?? pair.endId;
    if (nextBeginId === this.id || nextEndId === this.id) {
      throw new Error(`Reconnecting pair "${this.id}" to itself would create a self-loop`);
    }
    const stack: string[] = [nextBeginId, nextEndId];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const curId = stack.pop()!;
      if (curId === this.id) {
        throw new Error(`Reconnecting pair "${this.id}" would create a pair reference cycle`);
      }
      if (visited.has(curId)) continue;
      visited.add(curId);
      const target = doc.elements.get(curId);
      if (target?.kind === 'pair') {
        stack.push(target.beginId, target.endId);
      }
    }

    this.prev = {
      beginId: pair.beginId,
      endId: pair.endId,
      beginDot: pair.beginDot,
      endDot: pair.endDot,
    };
    if (this.patch.beginId !== undefined) pair.beginId = this.patch.beginId;
    if (this.patch.endId !== undefined) pair.endId = this.patch.endId;
    if (this.patch.beginDot !== undefined) pair.beginDot = this.patch.beginDot;
    if (this.patch.endDot !== undefined) pair.endDot = this.patch.endDot;
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prev === undefined) {
      throw new Error(`ReconnectPairCommand for "${this.id}" cannot undo before execute`);
    }
    const pair = requirePair(doc, this.id);
    pair.beginId = this.prev.beginId;
    pair.endId = this.prev.endId;
    pair.beginDot = this.prev.beginDot;
    pair.endDot = this.prev.endDot;
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    const ids = [this.id];
    if (this.patch.beginId !== undefined) ids.push(this.patch.beginId);
    if (this.patch.endId !== undefined) ids.push(this.patch.endId);
    if (this.prev !== undefined) ids.push(this.prev.beginId, this.prev.endId);
    return ids;
  }
}

/** Reverses a pair's direction (`beginId`/`endId`, `beginDot`/`endDot`, and bend point order). */
export class ReversePairCommand implements ScgCommand {
  readonly label = 'Reverse pair';
  private readonly id: string;
  private executed = false;

  constructor(id: string) {
    this.id = id;
  }

  private flip(doc: ScgDocument): void {
    const pair = requirePair(doc, this.id);
    const oldBeginId = pair.beginId;
    const oldBeginDot = pair.beginDot;
    pair.beginId = pair.endId;
    pair.endId = oldBeginId;
    pair.beginDot = pair.endDot;
    pair.endDot = oldBeginDot;
    pair.points.reverse();
  }

  execute(doc: ScgDocument): void {
    this.flip(doc);
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed) {
      throw new Error(`ReversePairCommand for "${this.id}" cannot undo before execute`);
    }
    this.flip(doc);
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    return [this.id];
  }
}
