/*
 * Generates human-readable level-4 SCs text on top of `resolveDocumentForScs` and
 * `humanizeResolvedScs`: co-located declarations + outgoing predicates, inline sc-links,
 * inline `{ ... }` sets, inline `... (* ... *)` helpers, merged `;` target lists,
 * global type deduplication, and clean block separation.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument } from '../../core/model.ts';
import { ScType } from '../../core/types.ts';
import { humanizeResolvedScs, type HumanizedScsPlan, type VirtualEdge } from './humanize.ts';
import { buildScsLayoutBlock } from './layoutExport.ts';
import { formatScsLayoutComment } from './layoutSchema.ts';
import { isActiveReservedKeynode, mapScsKeynodeToScType } from './mapping.ts';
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

interface EmittedNodeType {
  readonly scTypeBits: number;
  readonly keynode: string;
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
  readonly emittedNodeTypeByScsId: Map<string, EmittedNodeType>;
}

const AUTO_NODE_RE = /^\.\._?node_(\d+)$/;

function cmpScsId(a: string, b: string): number {
  const mA = AUTO_NODE_RE.exec(a);
  const mB = AUTO_NODE_RE.exec(b);
  if (mA !== null && mB !== null) {
    const diff = Number(mA[1]) - Number(mB[1]);
    if (diff !== 0) return diff;
  }
  return a < b ? -1 : a > b ? 1 : 0;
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
  const emittedNodeTypeByScsId = new Map<string, EmittedNodeType>();
  // Contours (`X = [* ... *]`) are intrinsically `sc_node_structure` in SCs 0.10;
  // do not re-emit redundant `<- sc_node_structure` on cross-scope proxy nodes for them.
  for (const contour of resolved.contours.values()) {
    emittedTypeDecl.add(`${contour.scsId}\0sc_node_structure`);
    emittedNodeTypeByScsId.set(contour.scsId, {
      scTypeBits: ScType.NodeStructure.value,
      keynode: 'sc_node_structure',
    });
  }
  // Pre-register non-inlined sc-links so a node sharing the same scsId cannot emit an incompatible `sc_node_*`.
  for (const [nodeId, node] of resolved.nodes) {
    if (node.isLink && !humanized.inlinedNodeIds.has(nodeId) && !emittedNodeTypeByScsId.has(node.scsId)) {
      emittedNodeTypeByScsId.set(node.scsId, { scTypeBits: ScType.NodeLink.value, keynode: 'sc_link' });
    }
  }

  const ctx: ScsFormatContext = {
    resolved,
    emitMainIdtf,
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
    emittedNodeTypeByScsId,
  };
}

/**
 * Verifies that declaring `keynode` on `scsId` is compatible with all previously emitted
 * type declarations for `scsId`. Returns the keynode to emit, or `undefined` on conflict.
 */
function resolveCompatibleTypeDecl(
  state: ScsWriteState,
  nodeId: string,
  scsId: string,
  keynode: string,
  fallbackIfIsolated: boolean,
): string | undefined {
  const nextBits = mapScsKeynodeToScType(keynode);
  if (nextBits === undefined) return keynode;
  const existing = state.emittedNodeTypeByScsId.get(scsId);
  if (existing === undefined) {
    state.emittedNodeTypeByScsId.set(scsId, { scTypeBits: nextBits, keynode });
    return keynode;
  }
  const merged = ScType.from(existing.scTypeBits).combine(ScType.from(nextBits));
  if (merged === null) {
    state.ctx.warnings.push(
      `Node "${nodeId}": scsId "${scsId}" has conflicting type "${keynode}" vs "${existing.keynode}"; skipped conflicting declaration`,
    );
    return fallbackIfIsolated ? existing.keynode : undefined;
  }
  state.emittedNodeTypeByScsId.set(scsId, {
    scTypeBits: merged.value,
    keynode: merged.value === existing.scTypeBits ? existing.keynode : keynode,
  });
  return keynode;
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

function emitEdgeGroups(
  state: ScsWriteState,
  scopeId: string,
  edges: readonly VirtualEdge[],
  pad: string,
  lines: string[],
): void {
  const bySubject = new Map<string, VirtualEdge[]>();
  const subjectOrder: string[] = [];
  for (const edge of edges) {
    const subj = scopeId !== NO_PARENT && edge.beginId === scopeId ? '' : state.ctx.refOf(edge.beginId);
    let list = bySubject.get(subj);
    if (list === undefined) {
      list = [];
      bySubject.set(subj, list);
      subjectOrder.push(subj);
    }
    list.push(edge);
  }
  subjectOrder.sort(cmpScsId);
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
        const compat = resolveCompatibleTypeDecl(state, node.element.id, node.scsId, 'sc_link_class', false);
        if (compat !== undefined) {
          state.emittedTypeDecl.add(typeKey);
          predicates.push({ header: '<-', renderTarget: () => compat });
        }
      }
    } else if (node.keynode !== 'sc_link' && node.keynode !== 'sc_node') {
      state.ctx.warnings.push(
        `Node "${node.element.id}": sc-link cannot also have node type "${node.keynode}" in sc-machine 0.10; exported as sc-link`,
      );
    }
  } else {
    const participatesInScope = scopeParticipants?.has(nodeId) ?? false;
    const isolatedInContour = scopeId !== NO_PARENT && !participatesInScope && !hasEmittedMain;
    const isActiveReserved = isActiveReservedKeynode(node.scsId);
    const skipMappedBoilerplate = Boolean(
      node.mappedStandardKeynode && state.participatingNodesGlobal.has(nodeId) && !isolatedInContour,
    );
    const skipReservedBoilerplate =
      isActiveReserved && (state.participatingNodesGlobal.has(nodeId) || hasEmittedMain) && !isolatedInContour;
    const needsGlobalType =
      node.keynode !== 'sc_node' ||
      (!state.participatingNodesGlobal.has(nodeId) && !(state.emitMainIdtf && node.mainIdtfs.length > 0));
    const typeKey = `${node.scsId}\0${node.keynode}`;

    if (
      !skipMappedBoilerplate &&
      !skipReservedBoilerplate &&
      (isolatedInContour || (needsGlobalType && !state.emittedTypeDecl.has(typeKey)))
    ) {
      const targetKeynode = isActiveReserved ? 'sc_node' : node.keynode;
      const compat = resolveCompatibleTypeDecl(state, node.element.id, node.scsId, targetKeynode, isolatedInContour);
      if (compat !== undefined) {
        state.emittedTypeDecl.add(`${node.scsId}\0${compat}`);
        predicates.push({ header: '<-', renderTarget: () => compat });
      }
    }
  }

  if (state.emitMainIdtf && node.mainIdtfs.length > 0) {
    predicates.push(...buildMainIdtfPredicates(state.ctx, scopeId, node.scsId, node.mainIdtfs));
  }
  for (const edge of outgoingSafe) predicates.push(edgeToPredicate(state.ctx, edge));

  emitSubjectStatement(node.scsId, predicates, pad, state.indent, targetLines);
}

function emitContourStage(
  state: ScsWriteState,
  scopeId: string,
  scope: ScopePlan,
  safeEdgesByContourId: ReadonlyMap<string, VirtualEdge[]>,
  depth: number,
  pad: string,
  lines: string[],
): void {
  let prevWasContour = false;
  for (const item of scope.contourStage) {
    if (item.kind === 'pair') {
      const pair = state.resolved.pairs.get(item.id);
      if (pair === undefined) continue;
      if (depth === 0 && lines.length > 0 && prevWasContour) lines.push('');
      if (pair.alias !== undefined) {
        emitAliasedPair(state, pair, pad, lines);
      } else if (!state.humanized.consumedPairIds.has(item.id)) {
        const edge = state.humanized.edgesByPairId.get(item.id);
        if (edge !== undefined) emitEdgeGroups(state, scopeId, [edge], pad, lines);
      }
      prevWasContour = false;
      continue;
    }
    const contour = state.resolved.contours.get(item.id);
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
    for (const edge of safeEdgesByContourId.get(item.id) ?? []) {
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
  if (parts.beforeEdges.length > 0) emitEdgeGroups(state, scopeId, parts.beforeEdges, pad, lines);

  // Block A: non-inlined nodes in scope in canonical scsId order, co-located with their type decl, mainIdtfs & outgoing safe edges.
  const sortedNodeIds = [...scope.nodeIds].sort((a, b) =>
    cmpScsId(state.resolved.nodes.get(a)?.scsId ?? a, state.resolved.nodes.get(b)?.scsId ?? b),
  );
  const emittedEdgeIds = new Set<string>();
  if (scopeId === NO_PARENT) {
    for (const nodeId of sortedNodeIds) {
      if (state.humanized.inlinedNodeIds.has(nodeId)) continue;
      emitLocalNode(state, scopeId, nodeId, parts.safeEdgesByNodeId, scopeParticipants, pad, emittedEdgeIds, lines);
    }
    const outerSubjectEdges = parts.safeEdgesBeforeContours.filter((e) => !emittedEdgeIds.has(e.pairId));
    if (outerSubjectEdges.length > 0) emitEdgeGroups(state, scopeId, outerSubjectEdges, pad, lines);
  } else {
    const localNodesWithEdges: string[] = [];
    const localBareDeclNodes: string[] = [];
    for (const nodeId of sortedNodeIds) {
      if (state.humanized.inlinedNodeIds.has(nodeId)) continue;
      if ((parts.safeEdgesByNodeId.get(nodeId)?.length ?? 0) > 0) localNodesWithEdges.push(nodeId);
      else localBareDeclNodes.push(nodeId);
    }
    const localNodesWithEdgesSet = new Set(localNodesWithEdges);
    const outerSubjectEdges = parts.safeEdgesBeforeContours.filter((e) => !localNodesWithEdgesSet.has(e.beginId));

    const factLines: string[] = [];
    if (outerSubjectEdges.length > 0) emitEdgeGroups(state, scopeId, outerSubjectEdges, pad, factLines);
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

  // Block C: child contours and interleaved dependent pairs, co-located with contour mainIdtfs.
  emitContourStage(state, scopeId, scope, parts.safeEdgesByContourId, depth, pad, lines);

  // Block D: remaining pairsAfterContours (aliased in topoOrder + deferred non-aliased).
  const hasTrailing = parts.afterAliased.length > 0 || parts.deferredAfterEdges.length > 0;
  if (depth === 0 && scope.contourStage.length > 0 && hasTrailing) lines.push('');
  for (const p of parts.afterAliased) emitAliasedPair(state, p, pad, lines);
  if (parts.deferredAfterEdges.length > 0) emitEdgeGroups(state, scopeId, parts.deferredAfterEdges, pad, lines);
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
