/*
 * Generates human-readable level-4 SCs text on top of `resolveDocumentForScs` and
 * `humanizeResolvedScs`: co-located declarations + outgoing predicates, inline sc-links,
 * inline `{ ... }` sets, inline `... (* ... *)` helpers, merged `;` target lists,
 * global type deduplication, and clean block separation.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument } from '../../core/model.ts';
import { humanizeResolvedScs, type VirtualEdge } from './humanize.ts';
import { buildScsLayoutBlock } from './layoutExport.ts';
import { formatScsLayoutComment } from './layoutSchema.ts';
import { resolveDocumentForScs, type ResolvedPair } from './resolve.ts';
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

export interface ScsWriteResult {
  text: string;
  warnings: string[];
}

export function writeScs(doc: ScgDocument, options: ScsWriteOptions = {}): ScsWriteResult {
  const emitMainIdtf = options.emitMainIdtf ?? true;
  const mapStandardKeynodes = options.mapStandardKeynodes ?? DEFAULT_MAP_STANDARD_KEYNODES;
  const indent = options.indent ?? '  ';
  const resolved = resolveDocumentForScs(doc, { mapStandardKeynodes });
  const warnings = [...resolved.warnings];
  const humanized = humanizeResolvedScs(resolved);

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

  const emitAliasedPair = (pair: ResolvedPair, pad: string, lines: string[]): void => {
    const begin = refOf(pair.beginTargetId);
    const end = refOf(pair.endTargetId);
    lines.push(`${pad}${pair.alias} = (${begin} ${pair.connector}${formatAttrSuffix(pair.attrs, refOf)} ${end});;`);
    if (emitMainIdtf && pair.mainIdtfs.length > 0) {
      const preds = buildMainIdtfPredicates(ctx, pair.scopeId, pair.alias!, pair.mainIdtfs);
      emitSubjectStatement(pair.alias!, preds, pad, indent, lines);
    }
  };

  const emitEdgeGroups = (edges: readonly VirtualEdge[], pad: string, lines: string[]): void => {
    const bySubject = new Map<string, VirtualEdge[]>();
    const subjectOrder: string[] = [];
    for (const edge of edges) {
      const subj = refOf(edge.beginId);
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
        bySubject.get(subj)!.map((edge) => edgeToPredicate(ctx, edge)),
        pad,
        indent,
        lines,
      );
    }
  };

  const emitScope = (scopeId: string, depth: number, lines: string[]): void => {
    const pad = indent.repeat(depth);
    const scope = resolved.scopes.get(scopeId);
    if (scope === undefined) return;

    const childContourSet = new Set(scope.contourIds);
    const scopeParticipants = participatingNodesInScope.get(scopeId);

    // Separate aliased vs unaliased in pairsBeforeContours & pairsAfterContours.
    const beforeAliased: ResolvedPair[] = [];
    const beforeEdges: VirtualEdge[] = [];
    for (const pid of scope.pairsBeforeContours) {
      const pair = resolved.pairs.get(pid);
      if (pair === undefined) continue;
      if (pair.alias !== undefined) beforeAliased.push(pair);
      else if (!humanized.consumedPairIds.has(pid)) {
        const edge = humanized.edgesByPairId.get(pid);
        if (edge !== undefined) beforeEdges.push(edge);
      }
    }

    const safeEdgesBeforeContours: VirtualEdge[] = [];
    const safeEdgesByContourId = new Map<string, VirtualEdge[]>();
    const afterAliased: ResolvedPair[] = [];
    const deferredAfterEdges: VirtualEdge[] = [];
    for (const pid of scope.pairsAfterContours) {
      const pair = resolved.pairs.get(pid);
      if (pair === undefined) continue;
      if (pair.alias !== undefined) {
        afterAliased.push(pair);
      } else if (!humanized.consumedPairIds.has(pid)) {
        const edge = humanized.edgesByPairId.get(pid);
        if (edge === undefined) continue;
        if (!edgeDependsOnPairAlias(resolved, edge)) {
          if (childContourSet.has(edge.beginId) && !childContourSet.has(edge.endId)) {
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
        } else {
          deferredAfterEdges.push(edge);
        }
      }
    }

    // Group safeEdgesBeforeContours by beginId.
    const safeEdgesByNodeId = new Map<string, VirtualEdge[]>();
    for (const edge of safeEdgesBeforeContours) {
      let list = safeEdgesByNodeId.get(edge.beginId);
      if (list === undefined) {
        list = [];
        safeEdgesByNodeId.set(edge.beginId, list);
      }
      list.push(edge);
    }

    // Block B-pre: pairsBeforeContours (aliases needed inside child contours).
    for (const p of beforeAliased) emitAliasedPair(p, pad, lines);
    if (beforeEdges.length > 0) emitEdgeGroups(beforeEdges, pad, lines);

    // Block A: non-inlined nodes in scope, co-located with their type decl, mainIdtfs & outgoing safe edges.
    const emittedEdgeIds = new Set<string>();
    const emitLocalNode = (nodeId: string, targetLines: string[]): void => {
      const node = resolved.nodes.get(nodeId);
      if (node === undefined) return;

      const predicates: PredicateEntry[] = [];
      const outgoingSafe = safeEdgesByNodeId.get(nodeId) ?? [];
      for (const e of outgoingSafe) {
        emittedEdgeIds.add(e.pairId);
      }
      const hasEmittedMain =
        emitMainIdtf &&
        node.mainIdtfs.some(
          (entry) => !ctx.emittedMainIdtf.has(mainIdtfKey(scopeId, node.scsId, entry.text, entry.lang)),
        );

      if (node.isLink) {
        targetLines.push(`${pad}${node.scsId} = ${formatLinkContent(ctx, node)};;`);
        if (node.keynode === 'sc_link_class' || node.keynode === 'sc_node_class') {
          const typeKey = `${node.scsId}\0sc_link_class`;
          if (!emittedTypeDecl.has(typeKey)) {
            emittedTypeDecl.add(typeKey);
            predicates.push({ header: '<-', renderTarget: () => 'sc_link_class' });
          }
        } else if (node.keynode !== 'sc_link' && node.keynode !== 'sc_node') {
          warnings.push(
            `Node "${node.element.id}": sc-link cannot also have node type "${node.keynode}" in sc-machine 0.10; exported as sc-link`,
          );
        }
      } else {
        const participatesInScope = scopeParticipants?.has(nodeId) ?? false;
        const isolatedInContour = scopeId !== NO_PARENT && !participatesInScope && !hasEmittedMain;
        const skipMappedBoilerplate = Boolean(
          node.mappedStandardKeynode && participatingNodesGlobal.has(nodeId) && !isolatedInContour,
        );
        const needsGlobalType =
          node.keynode !== 'sc_node' ||
          (!participatingNodesGlobal.has(nodeId) && !(emitMainIdtf && node.mainIdtfs.length > 0));
        const typeKey = `${node.scsId}\0${node.keynode}`;

        if (!skipMappedBoilerplate && (isolatedInContour || (needsGlobalType && !emittedTypeDecl.has(typeKey)))) {
          emittedTypeDecl.add(typeKey);
          predicates.push({ header: '<-', renderTarget: () => node.keynode });
        }
      }

      if (emitMainIdtf && node.mainIdtfs.length > 0) {
        predicates.push(...buildMainIdtfPredicates(ctx, scopeId, node.scsId, node.mainIdtfs));
      }
      for (const edge of outgoingSafe) predicates.push(edgeToPredicate(ctx, edge));

      emitSubjectStatement(node.scsId, predicates, pad, indent, targetLines);
    };

    if (scopeId === NO_PARENT) {
      for (const nodeId of scope.nodeIds) {
        if (humanized.inlinedNodeIds.has(nodeId)) continue;
        emitLocalNode(nodeId, lines);
      }

      const outerSubjectEdges = safeEdgesBeforeContours.filter((e) => !emittedEdgeIds.has(e.pairId));
      if (outerSubjectEdges.length > 0) emitEdgeGroups(outerSubjectEdges, pad, lines);
    } else {
      const localNodesWithEdges: string[] = [];
      const localBareDeclNodes: string[] = [];
      for (const nodeId of scope.nodeIds) {
        if (humanized.inlinedNodeIds.has(nodeId)) continue;
        if ((safeEdgesByNodeId.get(nodeId)?.length ?? 0) > 0) localNodesWithEdges.push(nodeId);
        else localBareDeclNodes.push(nodeId);
      }

      const localNodesWithEdgesSet = new Set(localNodesWithEdges);
      const outerSubjectEdges = safeEdgesBeforeContours.filter((e) => !localNodesWithEdgesSet.has(e.beginId));

      const factLines: string[] = [];
      if (outerSubjectEdges.length > 0) emitEdgeGroups(outerSubjectEdges, pad, factLines);
      for (const nodeId of localNodesWithEdges) emitLocalNode(nodeId, factLines);

      const declLines: string[] = [];
      for (const nodeId of localBareDeclNodes) emitLocalNode(nodeId, declLines);

      lines.push(...factLines);
      if (factLines.length > 0 && declLines.length > 0) lines.push('');
      lines.push(...declLines);
    }

    // Block C: child contours, co-located with their mainIdtfs.
    let prevWasContour = false;
    for (const contourId of scope.contourIds) {
      const contour = resolved.contours.get(contourId);
      if (contour === undefined) continue;
      const inner: string[] = [];
      emitScope(contour.element.id, depth + 1, inner);

      if (depth === 0 && lines.length > 0 && (!prevWasContour || inner.length > 0)) {
        lines.push('');
      }
      const contourPredicates: PredicateEntry[] = [];
      if (emitMainIdtf && contour.mainIdtfs.length > 0) {
        contourPredicates.push(...buildMainIdtfPredicates(ctx, scopeId, contour.scsId, contour.mainIdtfs));
      }
      for (const edge of safeEdgesByContourId.get(contourId) ?? []) {
        contourPredicates.push(edgeToPredicate(ctx, edge));
      }
      emitSubjectStatement(contour.scsId, contourPredicates, pad, indent, lines);
      if (inner.length === 0) lines.push(`${pad}${contour.scsId} = [* *];;`);
      else {
        lines.push(`${pad}${contour.scsId} = [*`);
        lines.push(...inner);
        lines.push(`${pad}*];;`);
      }
      prevWasContour = true;
    }

    // Block D: remaining pairsAfterContours (aliased in topoOrder + deferred non-aliased).
    const hasTrailing = afterAliased.length > 0 || deferredAfterEdges.length > 0;
    if (depth === 0 && scope.contourIds.length > 0 && hasTrailing) {
      lines.push('');
    }
    for (const p of afterAliased) emitAliasedPair(p, pad, lines);
    if (deferredAfterEdges.length > 0) emitEdgeGroups(deferredAfterEdges, pad, lines);
  };

  const lines: string[] = [];
  emitScope(NO_PARENT, 0, lines);
  if (lines.length === 0) return { text: '', warnings };
  let text = `${lines.join('\n')}\n`;
  if (options.includeLayout) {
    const layoutBlock = buildScsLayoutBlock(doc, resolved, humanized, { foldMainIdtf: emitMainIdtf });
    text += `\n${formatScsLayoutComment(layoutBlock)}\n`;
  }
  return { text, warnings };
}
