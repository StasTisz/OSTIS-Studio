/*
 * Shared resolution types and multilingual `nrel_main_idtf` collector for SCs export.
 */

import type { ScgContour, ScgElement, ScgNode, ScgPair } from '../../core/model.ts';
import { isValidScsSystemIdtf } from './mapping.ts';

/** Options controlling semantic resolution prior to SCs serialization. */
export interface ScsResolveOptions {
  /** Map canonical OSTIS standard node labels (e.g. `основной sc-идентификатор*`) to `nrel_*`/`rrel_*`/`lang_*`. */
  readonly mapStandardKeynodes?: boolean;
}

/** Normalized `nrel_main_idtf` text entry with optional validated language keynode id. */
export interface ResolvedMainIdtf {
  readonly text: string;
  /** Language system identifier (e.g. `lang_ru`, `lang_en`), or undefined for untagged fallback. */
  readonly lang?: string;
}

/** Level-4 attribute folded onto a resolved pair (`attr:` constant or `attr::` variable). */
export interface ResolvedPairAttr {
  /** Canonical resolved node id of the attribute (always a non-link node). */
  readonly attrNodeId: string;
  /** True for `::` (`VarPermPosArc`), false for `:` (`ConstPermPosArc`). */
  readonly isVar: boolean;
}

/** Canonical node metadata prepared for SCs export (`scsId`, keynode, constancy, link status, and scope). */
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

/** Resolved contour metadata prepared for SCs `[* ... *]` emission. */
export interface ResolvedContour {
  readonly element: ScgContour;
  readonly scsId: string;
  readonly mainIdtfs: readonly ResolvedMainIdtf[];
  /** Parent contour id, or NO_PARENT. */
  readonly scopeId: string;
}

/** Resolved pair record with bus/alias-resolved endpoints, folded attributes, and optional `@pair_N` alias. */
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

/** One interleaved entry in a scope's contour emission stage (contour or dependent aliased pair). */
export type ScopeContourStageItem =
  { readonly kind: 'contour'; readonly id: string } | { readonly kind: 'pair'; readonly id: string };

/** Ordered emission plan for one SCs scope (`NO_PARENT` or a contour). */
export interface ScopePlan {
  readonly nodeIds: string[];
  readonly contourIds: string[];
  /** Interleaved topological order of child contours and cross-contour dependent pairs. */
  readonly contourStage: ScopeContourStageItem[];
  /** Pairs in this scope emitted BEFORE child contours (a pair inside a child contour references their @alias). */
  readonly pairsBeforeContours: string[];
  /** Remaining pairs in this scope, in topological order. */
  readonly pairsAfterContours: string[];
}

/** Complete output of `resolveDocumentForScs` consumed by `humanizeResolvedScs` and `writeScs`. */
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

/** Mutable scratch version of `ScopePlan` assembled during resolution passes. */
export interface MutableScopePlan {
  nodeIds: string[];
  contourIds: string[];
  contourStage: ScopeContourStageItem[];
  pairsBeforeContours: string[];
  pairsAfterContours: string[];
}

/** Mutable scratch version of `ResolvedPair` assembled during attribute folding and alias assignment. */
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
