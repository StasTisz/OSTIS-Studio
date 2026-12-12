/*
 * Revision-keyed lazy `SceneGeometry` cache shared by `EditorController`.
 * Rebuilds scene geometry only when the document identity or revision changes.
 */

import type { ScgDocument } from '../core/model.ts';
import { buildSceneGeometry, type SceneGeometry } from '../rendering/geometry.ts';

/** Revision-keyed lazy cache avoiding redundant `buildSceneGeometry` recomputations between frames. */
export class GeometryCache {
  private cachedDoc: ScgDocument | null = null;
  private cachedRevision = -1;
  private cachedGeometry: SceneGeometry | null = null;

  /** Returns cached `SceneGeometry` for `(doc, revision)`, rebuilding lazily on mismatch. */
  get(doc: ScgDocument, revision: number): SceneGeometry {
    if (this.cachedGeometry === null || this.cachedDoc !== doc || this.cachedRevision !== revision) {
      this.cachedGeometry = buildSceneGeometry(doc);
      this.cachedDoc = doc;
      this.cachedRevision = revision;
    }
    return this.cachedGeometry;
  }

  /** Forces the next `get()` call to recompute scene geometry. */
  invalidate(): void {
    this.cachedGeometry = null;
    this.cachedDoc = null;
    this.cachedRevision = -1;
  }
}
