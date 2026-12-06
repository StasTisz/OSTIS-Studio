/*
 * Shared resolution types and multilingual `nrel_main_idtf` collector for SCs export.
 */

import type { ScgContour, ScgElement, ScgNode, ScgPair } from '../../core/model.ts';
import { isValidScsSystemIdtf } from './mapping.ts';

export interface ScsResolveOptions {
  /** Map canonical OSTIS standard node labels (e.g. `основной sc-идентификатор*`) to `nrel_*`/`rrel_*`/`lang_*`. */
  readonly mapStandardKeynodes?: boolean;
}

export interface ResolvedMainIdtf {
  readonly text: string;
  /** Language system identifier (e.g. `lang_ru`, `lang_en`), or undefined for untagged fallback. */
  readonly lang?: string;
}

export interface ResolvedPairAttr {
  /** Canonical resolved node id of the attribute (always a non-link node). */
  readonly attrNodeId: string;
  /** True for `::` (`VarPermPosArc`), false for `:` (`ConstPermPosArc`). */
  readonly isVar: boolean;
}

export interface ResolvedNode {
  readonly element: ScgNode;
  readonly scsId: string;
  readonly hasExplicitSystemIdtf: boolean;
  readonly mappedStandardKeynode?: boolean;
  readonly constancy: 'const' | 'var';
  readonly keynode: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  readonly isLink: boolean;
  /** Contour id the node lies in, or NO_PARENT. */
  readonly scopeId: string;
}

export interface ResolvedContour {
  readonly element: ScgContour;
  readonly scsId: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  /** Parent contour id, or NO_PARENT. */
  readonly scopeId: string;
}

export interface ResolvedPair {
  readonly element: ScgPair;
  /** e.g. "@pair_1", assigned when referenced by a non-folded pair or carrying `mainIdtfs`. */
  readonly alias?: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  readonly connector: string;
  /** Level-4 attributes folded onto this pair (`attr:` / `attr::`). */
  readonly attrs: readonly ResolvedPairAttr[];
  /** Resolved element id (never a bus id or visual alias clone). */
  readonly beginTargetId: string;
  readonly endTargetId: string;
  readonly scopeId: string;
}

export interface ScopePlan {
  readonly nodeIds: string[];
  readonly contourIds: string[];
  /** Pairs in this scope emitted BEFORE child contours (a pair inside a child contour references their @alias). */
  readonly pairsBeforeContours: string[];
  /** Remaining pairs in this scope, in topological order. */
  readonly pairsAfterContours: string[];
}

export interface ResolvedScsDocument {
  readonly nodes: Map<string, ResolvedNode>;
  readonly contours: Map<string, ResolvedContour>;
  readonly pairs: Map<string, ResolvedPair>;
  /** Keyed by NO_PARENT and by every contour id. */
  readonly scopes: Map<string, ScopePlan>;
  /** Canonical semantic node id for every `ScgNode` in the source document (resolving visual clones). */
  readonly canonicalNodeMap: ReadonlyMap<string, string>;
  /** Effective scope id (`NO_PARENT` or contour id) for every surviving element. */
  readonly scopeOfElement: ReadonlyMap<string, string>;
  readonly warnings: string[];
}

export interface MutableScopePlan {
  nodeIds: string[];
  contourIds: string[];
  pairsBeforeContours: string[];
  pairsAfterContours: string[];
}

export interface MutablePair {
  readonly element: ScgPair;
  readonly connector: string;
  readonly beginTargetId: string;
  readonly endTargetId: string;
  readonly scopeId: string;
  readonly mainIdtfs: ResolvedMainIdtf[];
  readonly attrs: ResolvedPairAttr[];
  alias?: string;
}

/** Collects non-empty multilingual identifiers in deterministic order (`lang_ru`, `lang_en`, others sorted). */
export function collectElementMainIdtfs(
  element: ScgElement,
  ownerLabel: string,
  warnings: string[],
): ResolvedMainIdtf[] {
  const entries: ResolvedMainIdtf[] = [];
  const otherLangs = Object.keys(element.mainIdtfs)
    .filter((lang) => lang !== 'lang_ru' && lang !== 'lang_en')
    .sort((a, b) => a.localeCompare(b));
  const orderedLangs = ['lang_ru', 'lang_en', ...otherLangs];

  for (const lang of orderedLangs) {
    const value = Object.hasOwn(element.mainIdtfs, lang) ? element.mainIdtfs[lang] : undefined;
    if (value === undefined || value.length === 0) continue;
    if (isValidScsSystemIdtf(lang)) {
      entries.push({ text: value, lang });
    } else {
      warnings.push(`${ownerLabel}: invalid language system identifier "${lang}"; exported without language tag`);
      entries.push({ text: value });
    }
  }
  return entries;
}
