/*
 * Cascade-delete command builder preserving valid SCg references and contour ancestry.
 */

import { NO_PARENT } from '../document.ts';
import { CompositeCommand, type ScgCommand } from '../history.ts';
import type { ElementKind, ScgDocument } from '../model.ts';
import { RemoveElementCommand, SetParentCommand } from './elementCommands.ts';
import { requireElement } from './shared.ts';

/** Options controlling cascade deletion of contours and their descendants. */
export interface DeleteOptions {
  /** If true, recursively delete elements inside deleted contours; if false (default), reparent them to the nearest surviving ancestor. */
  deleteContourChildren?: boolean;
}

const DELETE_ORDER: readonly ElementKind[] = ['pair', 'bus', 'node', 'contour'];

/**
 * Builds a single `CompositeCommand` that deletes `ids` together with all dependent buses,
 * incident pairs, and (optionally) contour children, reparenting surviving children otherwise.
 */
export function createDeleteCommand(
  doc: ScgDocument,
  ids: readonly string[],
  options: DeleteOptions = {},
): CompositeCommand {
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
    const survivingParentOf = (parentId: string): string => {
      let current = parentId;
      const visited = new Set<string>();
      while (current !== NO_PARENT && toDelete.has(current) && !visited.has(current)) {
        visited.add(current);
        const parent = doc.elements.get(current);
        if (parent === undefined) return NO_PARENT;
        current = parent.parentId;
      }
      return toDelete.has(current) ? NO_PARENT : current;
    };

    for (const element of doc.elements.values()) {
      if (toDelete.has(element.id)) continue;
      if (toDelete.has(element.parentId)) {
        commands.push(new SetParentCommand(element.id, survivingParentOf(element.parentId)));
      }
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
