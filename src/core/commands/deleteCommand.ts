/*
 * Cascade-delete command builder preserving valid SCg references, contour ancestry,
 * and visual alias canonical promotion.
 */

import { NO_PARENT } from '../document.ts';
import { CompositeCommand, type ScgCommand } from '../history.ts';
import type { ElementKind, ScgDocument, ScgNode } from '../model.ts';
import { RemoveElementCommand, SetParentCommand } from './elementCommands.ts';
import { requireElement, requireNode } from './shared.ts';

/** Options controlling cascade deletion of contours and their descendants. */
export interface DeleteOptions {
  /** If true, recursively delete elements inside deleted contours; if false (default), reparent them to the nearest surviving ancestor. */
  deleteContourChildren?: boolean;
}

/** Optional semantic metadata inherited by a promoted visual alias node when its canonical target is deleted. */
export interface InheritedCanonicalMetadata {
  readonly scAddr?: number;
  readonly systemIdtf?: string;
  readonly mainIdtfs?: Readonly<Record<string, string>>;
}

/** Reversible command that promotes a visual alias to canonical or rebinds it to another surviving node. */
export class RebindVisualAliasCommand implements ScgCommand {
  readonly label: string;
  private readonly id: string;
  private readonly nextAliasOfId: string | undefined;
  private readonly inherited?: InheritedCanonicalMetadata;
  private prev:
    | {
        visualAliasOfId: string | undefined;
        scAddr: number | undefined;
        systemIdtf: string;
        mainIdtfs: Record<string, string>;
      }
    | undefined;
  private executed = false;

  constructor(id: string, nextAliasOfId: string | undefined, inherited?: InheritedCanonicalMetadata) {
    this.id = id;
    this.nextAliasOfId = nextAliasOfId;
    if (inherited !== undefined) {
      this.inherited = {
        ...(inherited.scAddr !== undefined ? { scAddr: inherited.scAddr } : {}),
        ...(inherited.systemIdtf !== undefined ? { systemIdtf: inherited.systemIdtf } : {}),
        ...(inherited.mainIdtfs !== undefined ? { mainIdtfs: { ...inherited.mainIdtfs } } : {}),
      };
    }
    this.label = nextAliasOfId === undefined ? 'Promote visual alias' : 'Rebind visual alias';
  }

  execute(doc: ScgDocument): void {
    const node = requireNode(doc, this.id);
    if (this.nextAliasOfId !== undefined) {
      if (this.nextAliasOfId === this.id) {
        throw new Error(`Cannot rebind visual alias "${this.id}" to itself`);
      }
      const target = doc.elements.get(this.nextAliasOfId);
      if (target === undefined) throw new Error(`Visual alias target "${this.nextAliasOfId}" does not exist`);
      if (target.kind !== 'node') {
        throw new Error(`Visual alias target "${this.nextAliasOfId}" is a ${target.kind}, not a node`);
      }
      let cur: string | undefined = target.visualAliasOfId;
      const visited = new Set<string>([target.id]);
      while (cur !== undefined && !visited.has(cur)) {
        if (cur === this.id) {
          throw new Error(`Rebinding visual alias "${this.id}" to "${this.nextAliasOfId}" would create an alias cycle`);
        }
        visited.add(cur);
        const nextEl = doc.elements.get(cur);
        if (nextEl?.kind !== 'node') break;
        cur = nextEl.visualAliasOfId;
      }
    }
    this.prev = {
      visualAliasOfId: node.visualAliasOfId,
      scAddr: node.scAddr,
      systemIdtf: node.systemIdtf,
      mainIdtfs: { ...node.mainIdtfs },
    };
    if (this.nextAliasOfId === undefined) {
      delete node.visualAliasOfId;
    } else {
      node.visualAliasOfId = this.nextAliasOfId;
    }
    if (this.inherited !== undefined) {
      if (this.inherited.scAddr !== undefined && node.scAddr === undefined) {
        node.scAddr = this.inherited.scAddr;
      }
      if (this.inherited.systemIdtf !== undefined && node.systemIdtf.length === 0) {
        node.systemIdtf = this.inherited.systemIdtf;
      }
      if (this.inherited.mainIdtfs !== undefined) {
        for (const [lang, value] of Object.entries(this.inherited.mainIdtfs)) {
          if (lang === '__proto__' || value.length === 0) continue;
          const existing = Object.hasOwn(node.mainIdtfs, lang) ? node.mainIdtfs[lang] : undefined;
          if (existing === undefined || existing.length === 0) {
            node.mainIdtfs[lang] = value;
          }
        }
      }
    }
    this.executed = true;
  }

  undo(doc: ScgDocument): void {
    if (!this.executed || this.prev === undefined) {
      throw new Error(`RebindVisualAliasCommand for "${this.id}" cannot undo before execute`);
    }
    const node = requireNode(doc, this.id);
    if (this.prev.visualAliasOfId === undefined) delete node.visualAliasOfId;
    else node.visualAliasOfId = this.prev.visualAliasOfId;
    if (this.prev.scAddr === undefined) delete node.scAddr;
    else node.scAddr = this.prev.scAddr;
    node.systemIdtf = this.prev.systemIdtf;
    node.mainIdtfs = { ...this.prev.mainIdtfs };
    this.executed = false;
  }

  getAffectedElementIds(): Iterable<string> {
    const ids = [this.id];
    if (this.nextAliasOfId !== undefined) ids.push(this.nextAliasOfId);
    if (this.prev?.visualAliasOfId !== undefined) ids.push(this.prev.visualAliasOfId);
    return ids;
  }
}

const DELETE_ORDER: readonly ElementKind[] = ['pair', 'bus', 'node', 'contour'];

/** Merges semantic metadata along a deleted alias chain (rootmost canonical node has highest priority). */
function collectInheritedMetadata(deletedChain: readonly ScgNode[]): InheritedCanonicalMetadata {
  let scAddr: number | undefined;
  let systemIdtf: string | undefined;
  const mainIdtfs: Record<string, string> = {};
  for (let i = deletedChain.length - 1; i >= 0; i--) {
    const src = deletedChain[i]!;
    if (scAddr === undefined && src.scAddr !== undefined) scAddr = src.scAddr;
    if (systemIdtf === undefined && src.systemIdtf.length > 0) systemIdtf = src.systemIdtf;
    for (const [lang, value] of Object.entries(src.mainIdtfs)) {
      if (lang === '__proto__' || value.length === 0) continue;
      if (!Object.hasOwn(mainIdtfs, lang)) mainIdtfs[lang] = value;
    }
  }
  return {
    ...(scAddr !== undefined ? { scAddr } : {}),
    ...(systemIdtf !== undefined ? { systemIdtf } : {}),
    ...(Object.keys(mainIdtfs).length > 0 ? { mainIdtfs } : {}),
  };
}

/** True when walking `visualAliasOfId` (respecting already-planned rebinds) from `startId` reaches `forbiddenId`. */
function aliasChainReaches(
  doc: ScgDocument,
  startId: string,
  forbiddenId: string,
  plannedAlias: ReadonlyMap<string, string | undefined>,
): boolean {
  let cur: string | undefined = startId;
  const visited = new Set<string>();
  while (cur !== undefined && !visited.has(cur)) {
    if (cur === forbiddenId) return true;
    visited.add(cur);
    if (plannedAlias.has(cur)) {
      cur = plannedAlias.get(cur);
      continue;
    }
    const el = doc.elements.get(cur);
    if (el?.kind !== 'node') break;
    cur = el.visualAliasOfId;
  }
  return false;
}

/** Deterministic canonical key for a deleted alias chain: tail node id, or min id inside a deleted cycle. */
function deletedChainCanonicalKey(
  deletedChain: readonly ScgNode[],
  cycleHitId: string | undefined,
  fallbackId: string,
): string {
  if (deletedChain.length === 0) return fallbackId;
  if (cycleHitId !== undefined) {
    const cycleStart = deletedChain.findIndex((n) => n.id === cycleHitId);
    if (cycleStart >= 0) {
      let minId = deletedChain[cycleStart]!.id;
      for (let i = cycleStart + 1; i < deletedChain.length; i++) {
        if (deletedChain[i]!.id < minId) minId = deletedChain[i]!.id;
      }
      return minId;
    }
  }
  return deletedChain[deletedChain.length - 1]!.id;
}

/**
 * Builds a single `CompositeCommand` that deletes `ids` together with all dependent buses,
 * incident pairs, and (optionally) contour children. Surviving contour children are reparented
 * safely without creating cycles, and surviving `visualAliasOfId` clones are rebound or promoted
 * into a new canonical node with reversible metadata transfer.
 */
export function createDeleteCommand(
  doc: ScgDocument,
  ids: readonly string[],
  options: DeleteOptions = {},
): CompositeCommand {
  if (ids.length === 0) {
    throw new Error('createDeleteCommand requires at least one element id');
  }

  const deleteContourChildren = options.deleteContourChildren ?? false;
  const toDelete = new Set<string>();
  for (const id of ids) {
    requireElement(doc, id);
    toDelete.add(id);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const element of doc.elements.values()) {
      if (toDelete.has(element.id)) continue;
      if (deleteContourChildren && toDelete.has(element.parentId)) {
        toDelete.add(element.id);
        changed = true;
        continue;
      }
      if (element.kind === 'bus' && toDelete.has(element.ownerId)) {
        toDelete.add(element.id);
        changed = true;
        continue;
      }
      if (element.kind === 'pair' && (toDelete.has(element.beginId) || toDelete.has(element.endId))) {
        toDelete.add(element.id);
        changed = true;
      }
    }
  }

  const commands: ScgCommand[] = [];

  if (!deleteContourChildren) {
    const survivingParentOf = (elementId: string, parentId: string): string => {
      let current = parentId;
      const visited = new Set<string>([elementId]);
      while (current !== NO_PARENT && toDelete.has(current) && !visited.has(current)) {
        visited.add(current);
        const parent = doc.elements.get(current);
        if (parent?.kind !== 'contour') return NO_PARENT;
        current = parent.parentId;
      }
      if (current === NO_PARENT || toDelete.has(current) || visited.has(current)) return NO_PARENT;
      const candidate = doc.elements.get(current);
      if (candidate?.kind !== 'contour') return NO_PARENT;
      if (doc.elements.get(elementId)?.kind === 'contour') {
        let ancestor = candidate.parentId;
        const ancVisited = new Set<string>([candidate.id]);
        while (ancestor !== NO_PARENT && !ancVisited.has(ancestor)) {
          if (ancestor === elementId) return NO_PARENT;
          ancVisited.add(ancestor);
          const ancEl = doc.elements.get(ancestor);
          if (ancEl?.kind !== 'contour') break;
          ancestor = ancEl.parentId;
        }
      }
      return current;
    };

    for (const element of doc.elements.values()) {
      if (toDelete.has(element.id)) continue;
      if (toDelete.has(element.parentId)) {
        commands.push(new SetParentCommand(element.id, survivingParentOf(element.id, element.parentId)));
      }
    }
  }

  // Promote first surviving visual alias per deleted canonical group and rebind remaining surviving clones.
  const promotedByDeletedRoot = new Map<string, string>();
  const plannedAlias = new Map<string, string | undefined>();
  for (const element of doc.elements.values()) {
    if (toDelete.has(element.id) || element.kind !== 'node' || element.visualAliasOfId === undefined) continue;
    if (!toDelete.has(element.visualAliasOfId)) continue;

    const deletedChain: ScgNode[] = [];
    const visited = new Set<string>([element.id]);
    let curId: string | undefined = element.visualAliasOfId;
    let survivingTargetId: string | undefined;
    let cycleHitId: string | undefined;

    while (curId !== undefined) {
      if (visited.has(curId)) {
        cycleHitId = curId;
        break;
      }
      visited.add(curId);
      const curEl = doc.elements.get(curId);
      if (curEl?.kind !== 'node') break;
      if (!toDelete.has(curEl.id)) {
        if (!aliasChainReaches(doc, curEl.id, element.id, plannedAlias)) {
          survivingTargetId = curEl.id;
        }
        break;
      }
      deletedChain.push(curEl);
      curId = curEl.visualAliasOfId;
    }

    if (survivingTargetId !== undefined) {
      plannedAlias.set(element.id, survivingTargetId);
      commands.push(new RebindVisualAliasCommand(element.id, survivingTargetId));
      continue;
    }

    const rootDeletedId = deletedChainCanonicalKey(deletedChain, cycleHitId, element.visualAliasOfId);
    const promotedId = promotedByDeletedRoot.get(rootDeletedId);
    if (promotedId === undefined) {
      promotedByDeletedRoot.set(rootDeletedId, element.id);
      plannedAlias.set(element.id, undefined);
      commands.push(new RebindVisualAliasCommand(element.id, undefined, collectInheritedMetadata(deletedChain)));
    } else {
      plannedAlias.set(element.id, promotedId);
      commands.push(new RebindVisualAliasCommand(element.id, promotedId));
    }
  }

  for (const kind of DELETE_ORDER) {
    for (const element of doc.elements.values()) {
      if (element.kind === kind && toDelete.has(element.id)) {
        commands.push(new RemoveElementCommand(element.id));
      }
    }
  }

  const label = toDelete.size === 1 ? 'Delete element' : `Delete ${toDelete.size} elements`;
  return new CompositeCommand(label, commands);
}
