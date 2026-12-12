/*
 * Headless selection and hover state store for `EditorController`.
 */

/** Headless store tracking selected element IDs and the passive hover highlight target. */
export class SelectionStore {
  private readonly selectedIds = new Set<string>();
  private hoveredId: string | null = null;

  getSelectedIds(): ReadonlySet<string> {
    return this.selectedIds;
  }

  getHoveredId(): string | null {
    return this.hoveredId;
  }

  /** Updates passive hover element id. Returns `true` iff the hover target changed. */
  setHoveredId(id: string | null): boolean {
    if (this.hoveredId === id) return false;
    this.hoveredId = id;
    return true;
  }

  /** Replaces the current selection with `ids`, optionally filtering by `hasElement`. */
  select(ids: readonly string[], hasElement?: (id: string) => boolean): void {
    this.selectedIds.clear();
    for (const id of ids) {
      if (hasElement === undefined || hasElement(id)) {
        this.selectedIds.add(id);
      }
    }
  }

  add(id: string): boolean {
    if (this.selectedIds.has(id)) return false;
    this.selectedIds.add(id);
    return true;
  }

  remove(id: string): boolean {
    return this.selectedIds.delete(id);
  }

  toggle(id: string): void {
    if (this.selectedIds.has(id)) this.selectedIds.delete(id);
    else this.selectedIds.add(id);
  }

  /** Clears selection. Returns `true` iff at least one element was previously selected. */
  clear(): boolean {
    if (this.selectedIds.size === 0) return false;
    this.selectedIds.clear();
    return true;
  }

  /** Clears both selection and hover state (used when loading a fresh document). */
  clearAll(): void {
    this.selectedIds.clear();
    this.hoveredId = null;
  }

  /** Removes any selected or hovered ids no longer present in the document. */
  prune(hasElement: (id: string) => boolean): boolean {
    let changed = false;
    for (const id of [...this.selectedIds]) {
      if (!hasElement(id)) {
        this.selectedIds.delete(id);
        changed = true;
      }
    }
    if (this.hoveredId !== null && !hasElement(this.hoveredId)) {
      this.hoveredId = null;
      changed = true;
    }
    return changed;
  }
}
