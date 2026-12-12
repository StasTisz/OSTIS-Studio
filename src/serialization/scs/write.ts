/*
 * Generates human-readable level-4 SCs text on top of `resolveDocumentForScs` and
 * `humanizeResolvedScs`: co-located declarations + outgoing predicates, inline sc-links,
 * inline `{ ... }` sets, inline `... (* ... *)` helpers, merged `;` target lists,
 * global type deduplication, and clean block separation.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument } from '../../core/model.ts';
import { humanizeResolvedScs, type HumanizedScsPlan, type VirtualEdge } from './humanize.ts';
import { buildScsLayoutBlock } from './layoutExport.ts';
import { formatScsLayoutComment } from './layoutSchema.ts';
import { resolveDocumentForScs, type ResolvedPair, type ResolvedScsDocument, type ScopePlan } from './resolve.ts';
import {
  buildMainIdtfPredicates,
  collectParticipatingNodes,
  collectPreEmittedMainIdtfs,
  edgeDependsOnPairAlias,
  edgeToPredicate,
  emitSubjectStatement,
  formatAttrSuffix,
  formatLinkContent,
  mainIdtfKey,
  type PredicateEntry,
  type ScsFormatContext,
} from './writeFormat.ts';

/** Default setting for substituting standard OSTIS keynodes on SCs export (false keeps exact systemIds). */
export const DEFAULT_MAP_STANDARD_KEYNODES = false;

/** Formatting, keynode-mapping, and `@ostis-studio-layout:v1` options for `writeScs`. */
export interface ScsWriteOptions {
  /** Emit `=> nrel_main_idtf: [...];;` for elements carrying `mainIdtfs` or fallback identifiers. Default: true. */
  emitMainIdtf?: boolean;
  /** Map canonical OSTIS standard node labels (e.g. `основной sc-идентификатор*`, `Русский язык`) to keynodes. Default: false. */
  mapStandardKeynodes?: boolean;
  /** Indentation string inside contours, sets, helpers and grouped predicate lists. Default: two spaces. */
  indent?: string;
  /** Append a non-destructive `@ostis-studio-layout:v1` comment preserving SCg geometry. Default: false. */
  includeLayout?: boolean;
}

/** Generated SCs 0.10 text and non-fatal export warnings returned by `writeScs`. */
export interface ScsWriteResult {
  text: string;
  warnings: string[];
}

interface ScsWriteState {
  readonly resolved: ResolvedScsDocument;
  readonly humanized: HumanizedScsPlan;
  readonly ctx: ScsFormatContext;
  readonly emitMainIdtf: boolean;
  readonly indent: string;
  readonly participatingNodesGlobal: ReadonlySet<string>;
  readonly participatingNodesInScope: ReadonlyMap<string, ReadonlySet<string>>;
  readonly emittedTypeDecl: Set<string>;
}

interface ScopePairPartitions {
  readonly beforeAliased: ResolvedPair[];
  readonly beforeEdges: VirtualEdge[];
  readonly safeEdgesBeforeContours: VirtualEdge[];
  readonly safeEdgesByNodeId: Map<string, VirtualEdge[]>;
  readonly safeEdgesByContourId: Map<string, VirtualEdge[]>;
  readonly afterAliased: ResolvedPair[];
  readonly deferredAfterEdges: VirtualEdge[];
}

function createWriteState(
  resolved: ResolvedScsDocument,
  humanized: HumanizedScsPlan,
  emitMainIdtf: boolean,
  indent: string,
): ScsWriteState {
  const warnings = [...resolved.warnings];
  const { participatingNodesGlobal, participatingNodesInScope } = collectParticipatingNodes(resolved, humanized);

  const refOf = (targetId: string): string => {
    const node = resolved.nodes.get(targetId);
    if (node !== undefined) return node.scsId;
    const contour = resolved.contours.get(targetId);
    if (contour !== undefined) return contour.scsId;
    const pair = resolved.pairs.get(targetId);
    if (pair !== undefined && pair.alias !== undefined) return pair.alias;
    throw new Error(`SCs writer: element "${targetId}" cannot be referenced`);
  };

  const emittedTypeDecl = new Set<string>();
  // Contours (`X = [* ... *]`) are intrinsically `sc_node_structure` in SCs 0.10;
  // do not re-emit redundant `<- sc_node_structure` on cross-scope proxy nodes for them.
  for (const contour of resolved.contours.values()) {
    emittedTypeDecl.add(`${contour.scsId}\0sc_node_structure`);
  }

  const ctx: ScsFormatContext = {
    resolved,
    indent,
    warnings,
    emittedMainIdtf: collectPreEmittedMainIdtfs(resolved, refOf),
    emittedLinkIds: new Set<string>(),
    refOf,
  };

  return {
    resolved,
    humanized,
    ctx,
    emitMainIdtf,
    indent,
    participatingNodesGlobal,
    participatingNodesInScope,
    emittedTypeDecl,
  };
}

function emitAliasedPair(state: ScsWriteState, pair: ResolvedPair, pad: string, lines: string[]): void {
  const begin = state.ctx.refOf(pair.beginTargetId);
  const end = state.ctx.refOf(pair.endTargetId);
  lines.push(
    `${pad}${pair.alias} = (${begin} ${pair.connector}${formatAttrSuffix(pair.attrs, state.ctx.refOf)} ${end});;`,
  );
  if (state.emitMainIdtf && pair.mainIdtfs.length > 0) {
    const preds = buildMainIdtfPredicates(state.ctx, pair.scopeId, pair.alias!, pair.mainIdtfs);
    emitSubjectStatement(pair.alias!, preds, pad, state.indent, lines);
  }
}

function emitEdgeGroups(state: ScsWriteState, edges: readonly VirtualEdge[], pad: string, lines: string[]): void {
  const bySubject = new Map<string, VirtualEdge[]>();
  const subjectOrder: string[] = [];
  for (const edge of edges) {
    const subj = state.ctx.refOf(edge.beginId);
    let list = bySubject.get(subj);
    if (list === undefined) {
      list = [];
      bySubject.set(subj, list);
      subjectOrder.push(subj);
    }
    list.push(edge);
  }
  for (const subj of subjectOrder) {
    emitSubjectStatement(
      subj,
      bySubject.get(subj)!.map((edge) => edgeToPredicate(state.ctx, edge)),
      pad,
      state.indent,
      lines,
    );
  }
}

function partitionScopePairs(state: ScsWriteState, scope: ScopePlan): ScopePairPartitions {
  const childContourSet = new Set(scope.contourIds);
  const beforeAliased: ResolvedPair[] = [];
  const beforeEdges: VirtualEdge[] = [];
  for (const pid of scope.pairsBeforeContours) {
    const pair = state.resolved.pairs.get(pid);
    if (pair === undefined) continue;
    if (pair.alias !== undefined) beforeAliased.push(pair);
    else if (!state.humanized.consumedPairIds.has(pid)) {
      const edge = state.humanized.edgesByPairId.get(pid);
      if (edge !== undefined) beforeEdges.push(edge);
    }
  }

  const safeEdgesBeforeContours: VirtualEdge[] = [];
  const safeEdgesByContourId = new Map<string, VirtualEdge[]>();
  const afterAliased: ResolvedPair[] = [];
  const deferredAfterEdges: VirtualEdge[] = [];
  for (const pid of scope.pairsAfterContours) {
    const pair = state.resolved.pairs.get(pid);
    if (pair === undefined) continue;
    if (pair.alias !== undefined) {
      afterAliased.push(pair);
      continue;
    }
    if (state.humanized.consumedPairIds.has(pid)) continue;
    const edge = state.humanized.edgesByPairId.get(pid);
    if (edge === undefined) continue;
    if (edgeDependsOnPairAlias(state.resolved, edge)) {
      deferredAfterEdges.push(edge);
    } else if (childContourSet.has(edge.beginId) && !childContourSet.has(edge.endId)) {
      let list = safeEdgesByContourId.get(edge.beginId);
      if (list === undefined) {
        list = [];
        safeEdgesByContourId.set(edge.beginId, list);
      }
      list.push(edge);
    } else if (!childContourSet.has(edge.beginId)) {
      safeEdgesBeforeContours.push(edge);
    } else {
      deferredAfterEdges.push(edge);
    }
  }

  const safeEdgesByNodeId = new Map<string, VirtualEdge[]>();
  for (const edge of safeEdgesBeforeContours) {
    let list = safeEdgesByNodeId.get(edge.beginId);
    if (list === undefined) {
      list = [];
      safeEdgesByNodeId.set(edge.beginId, list);
    }
    list.push(edge);
  }

  return {
    beforeAliased,
    beforeEdges,
    safeEdgesBeforeContours,
    safeEdgesByNodeId,
    safeEdgesByContourId,
    afterAliased,
    deferredAfterEdges,
  };
}

function emitLocalNode(
  state: ScsWriteState,
  scopeId: string,
  nodeId: string,
  safeEdgesByNodeId: ReadonlyMap<string, VirtualEdge[]>,
  scopeParticipants: ReadonlySet<string> | undefined,
  pad: string,
  emittedEdgeIds: Set<string>,
  targetLines: string[],
): void {
  const node = state.resolved.nodes.get(nodeId);
  if (node === undefined) return;

  const predicates: PredicateEntry[] = [];
  const outgoingSafe = safeEdgesByNodeId.get(nodeId) ?? [];
  for (const e of outgoingSafe) emittedEdgeIds.add(e.pairId);

  const hasEmittedMain =
    state.emitMainIdtf &&
    node.mainIdtfs.some(
      (entry) => !state.ctx.emittedMainIdtf.has(mainIdtfKey(scopeId, node.scsId, entry.text, entry.lang)),
    );

  if (node.isLink) {
    targetLines.push(`${pad}${node.scsId} = ${formatLinkContent(state.ctx, node)};;`);
    if (node.keynode === 'sc_link_class' || node.keynode === 'sc_node_class') {
      const typeKey = `${node.scsId}\0sc_link_class`;
      if (!state.emittedTypeDecl.has(typeKey)) {
        state.emittedTypeDecl.add(typeKey);
        predicates.push({ header: '<-', renderTarget: () => 'sc_link_class' });
      }
    } else if (node.keynode !== 'sc_link' && node.keynode !== 'sc_node') {
      state.ctx.warnings.push(
        `Node "${node.element.id}": sc-link cannot also have node type "${node.keynode}" in sc-machine 0.10; exported as sc-link`,
      );
    }
  } else {
    const participatesInScope = scopeParticipants?.has(nodeId) ?? false;
    const isolatedInContour = scopeId !== NO_PARENT && !participatesInScope && !hasEmittedMain;
    const skipMappedBoilerplate = Boolean(
      node.mappedStandardKeynode && state.participatingNodesGlobal.has(nodeId) && !isolatedInContour,
    );
    const needsGlobalType =
      node.keynode !== 'sc_node' ||
      (!state.participatingNodesGlobal.has(nodeId) && !(state.emitMainIdtf && node.mainIdtfs.length > 0));
    const typeKey = `${node.scsId}\0${node.keynode}`;

    if (!skipMappedBoilerplate && (isolatedInContour || (needsGlobalType && !state.emittedTypeDecl.has(typeKey)))) {
      state.emittedTypeDecl.add(typeKey);
      predicates.push({ header: '<-', renderTarget: () => node.keynode });
    }
  }

  if (state.emitMainIdtf && node.mainIdtfs.length > 0) {
    predicates.push(...buildMainIdtfPredicates(state.ctx, scopeId, node.scsId, node.mainIdtfs));
  }
  for (const edge of outgoingSafe) predicates.push(edgeToPredicate(state.ctx, edge));

  emitSubjectStatement(node.scsId, predicates, pad, state.indent, targetLines);
}

function emitChildContours(
  state: ScsWriteState,
  scopeId: string,
  scope: ScopePlan,
  safeEdgesByContourId: ReadonlyMap<string, VirtualEdge[]>,
  depth: number,
  pad: string,
  lines: string[],
): void {
  let prevWasContour = false;
  for (const contourId of scope.contourIds) {
    const contour = state.resolved.contours.get(contourId);
    if (contour === undefined) continue;
    const inner: string[] = [];
    emitScope(state, contour.element.id, depth + 1, inner);

    if (depth === 0 && lines.length > 0 && (!prevWasContour || inner.length > 0)) {
      lines.push('');
    }
    const contourPredicates: PredicateEntry[] = [];
    if (state.emitMainIdtf && contour.mainIdtfs.length > 0) {
      contourPredicates.push(...buildMainIdtfPredicates(state.ctx, scopeId, contour.scsId, contour.mainIdtfs));
    }
    for (const edge of safeEdgesByContourId.get(contourId) ?? []) {
      contourPredicates.push(edgeToPredicate(state.ctx, edge));
    }
    emitSubjectStatement(contour.scsId, contourPredicates, pad, state.indent, lines);
    if (inner.length === 0) lines.push(`${pad}${contour.scsId} = [* *];;`);
    else {
      lines.push(`${pad}${contour.scsId} = [*`);
      lines.push(...inner);
      lines.push(`${pad}*];;`);
    }
    prevWasContour = true;
  }
}

function emitScope(state: ScsWriteState, scopeId: string, depth: number, lines: string[]): void {
  const pad = state.indent.repeat(depth);
  const scope = state.resolved.scopes.get(scopeId);
  if (scope === undefined) return;

  const scopeParticipants = state.participatingNodesInScope.get(scopeId);
  const parts = partitionScopePairs(state, scope);

  // Block B-pre: pairsBeforeContours (aliases needed inside child contours).
  for (const p of parts.beforeAliased) emitAliasedPair(state, p, pad, lines);
  if (parts.beforeEdges.length > 0) emitEdgeGroups(state, parts.beforeEdges, pad, lines);

  // Block A: non-inlined nodes in scope, co-located with their type decl, mainIdtfs & outgoing safe edges.
  const emittedEdgeIds = new Set<string>();
  if (scopeId === NO_PARENT) {
    for (const nodeId of scope.nodeIds) {
      if (state.humanized.inlinedNodeIds.has(nodeId)) continue;
      emitLocalNode(state, scopeId, nodeId, parts.safeEdgesByNodeId, scopeParticipants, pad, emittedEdgeIds, lines);
    }
    const outerSubjectEdges = parts.safeEdgesBeforeContours.filter((e) => !emittedEdgeIds.has(e.pairId));
    if (outerSubjectEdges.length > 0) emitEdgeGroups(state, outerSubjectEdges, pad, lines);
  } else {
    const localNodesWithEdges: string[] = [];
    const localBareDeclNodes: string[] = [];
    for (const nodeId of scope.nodeIds) {
      if (state.humanized.inlinedNodeIds.has(nodeId)) continue;
      if ((parts.safeEdgesByNodeId.get(nodeId)?.length ?? 0) > 0) localNodesWithEdges.push(nodeId);
      else localBareDeclNodes.push(nodeId);
    }
    const localNodesWithEdgesSet = new Set(localNodesWithEdges);
    const outerSubjectEdges = parts.safeEdgesBeforeContours.filter((e) => !localNodesWithEdgesSet.has(e.beginId));

    const factLines: string[] = [];
    if (outerSubjectEdges.length > 0) emitEdgeGroups(state, outerSubjectEdges, pad, factLines);
    for (const nodeId of localNodesWithEdges) {
      emitLocalNode(state, scopeId, nodeId, parts.safeEdgesByNodeId, scopeParticipants, pad, emittedEdgeIds, factLines);
    }
    const declLines: string[] = [];
    for (const nodeId of localBareDeclNodes) {
      emitLocalNode(state, scopeId, nodeId, parts.safeEdgesByNodeId, scopeParticipants, pad, emittedEdgeIds, declLines);
    }

    lines.push(...factLines);
    if (factLines.length > 0 && declLines.length > 0) lines.push('');
    lines.push(...declLines);
  }

  // Block C: child contours, co-located with their mainIdtfs.
  emitChildContours(state, scopeId, scope, parts.safeEdgesByContourId, depth, pad, lines);

  // Block D: remaining pairsAfterContours (aliased in topoOrder + deferred non-aliased).
  const hasTrailing = parts.afterAliased.length > 0 || parts.deferredAfterEdges.length > 0;
  if (depth === 0 && scope.contourIds.length > 0 && hasTrailing) lines.push('');
  for (const p of parts.afterAliased) emitAliasedPair(state, p, pad, lines);
  if (parts.deferredAfterEdges.length > 0) emitEdgeGroups(state, parts.deferredAfterEdges, pad, lines);
}

/** Serializes an `ScgDocument` into humanized, `sc-builder`-valid SCs 0.10 text with optional trailing layout block. */
export function writeScs(doc: ScgDocument, options: ScsWriteOptions = {}): ScsWriteResult {
  const emitMainIdtf = options.emitMainIdtf ?? true;
  const mapStandardKeynodes = options.mapStandardKeynodes ?? DEFAULT_MAP_STANDARD_KEYNODES;
  const indent = options.indent ?? '  ';
  const resolved = resolveDocumentForScs(doc, { mapStandardKeynodes });
  const humanized = humanizeResolvedScs(resolved);
  const state = createWriteState(resolved, humanized, emitMainIdtf, indent);

  const lines: string[] = [];
  emitScope(state, NO_PARENT, 0, lines);
  if (lines.length === 0) return { text: '', warnings: state.ctx.warnings };
  let text = `${lines.join('\n')}\n`;
  if (options.includeLayout) {
    const layoutBlock = buildScsLayoutBlock(doc, resolved, humanized, { foldMainIdtf: emitMainIdtf });
    text += `\n${formatScsLayoutComment(layoutBlock)}\n`;
  }
  return { text, warnings: state.ctx.warnings };
}
