/*
 * Generates human-readable level-4 SCs text on top of `resolveDocumentForScs` and
 * `humanizeResolvedScs`: co-located declarations + outgoing predicates, inline sc-links,
 * inline `{ ... }` sets, inline `... (* ... *)` helpers, merged `;` target lists,
 * global type deduplication, and clean block separation.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument } from '../../core/model.ts';
import { humanizeResolvedScs, type InlineTarget, type VirtualEdge } from './humanize.ts';
import { escapeScsContent, formatScsContent } from './mapping.ts';
import {
  resolveDocumentForScs,
  type ResolvedMainIdtf,
  type ResolvedNode,
  type ResolvedPair,
  type ResolvedPairAttr,
} from './resolve.ts';

/** Default setting for substituting standard OSTIS keynodes on SCs export (false keeps exact systemIds). */
export const DEFAULT_MAP_STANDARD_KEYNODES = false;

export interface ScsWriteOptions {
  /** Emit `=> nrel_main_idtf: [...];;` for elements carrying `mainIdtfs` or fallback identifiers. Default: true. */
  emitMainIdtf?: boolean;
  /** Map canonical OSTIS standard node labels (e.g. `основной sc-идентификатор*`, `Русский язык`) to keynodes. Default: false. */
  mapStandardKeynodes?: boolean;
  /** Indentation string inside contours, sets, helpers and grouped predicate lists. Default: two spaces. */
  indent?: string;
}

export interface ScsWriteResult {
  text: string;
  warnings: string[];
}

interface PredicateEntry {
  readonly header: string;
  readonly renderTarget: (targetPad: string) => string;
}

export function writeScs(doc: ScgDocument, options: ScsWriteOptions = {}): ScsWriteResult {
  const emitMainIdtf = options.emitMainIdtf ?? true;
  const mapStandardKeynodes = options.mapStandardKeynodes ?? DEFAULT_MAP_STANDARD_KEYNODES;
  const indent = options.indent ?? '  ';
  const resolved = resolveDocumentForScs(doc, { mapStandardKeynodes });
  const warnings = [...resolved.warnings];
  const humanized = humanizeResolvedScs(resolved);

  // Collect all node ids actively mentioned anywhere in non-consumed pairs or inlined trees.
  const participatingNodesGlobal = new Set<string>();
  const participatingNodesInScope = new Map<string, Set<string>>();
  const markScopeNode = (scopeId: string, nodeId: string): void => {
    if (!resolved.nodes.has(nodeId)) return;
    participatingNodesGlobal.add(nodeId);
    let set = participatingNodesInScope.get(scopeId);
    if (set === undefined) {
      set = new Set();
      participatingNodesInScope.set(scopeId, set);
    }
    set.add(nodeId);
  };

  const collectInlineParticipants = (scopeId: string, inline: InlineTarget | undefined): void => {
    if (inline === undefined) return;
    if (inline.kind === 'link') {
      for (const tagId of inline.tagNodeIds) markScopeNode(scopeId, tagId);
    } else if (inline.kind === 'set') {
      for (const m of inline.members) {
        for (const attr of m.attrs) markScopeNode(scopeId, attr.attrNodeId);
        markScopeNode(scopeId, m.targetId);
        collectInlineParticipants(scopeId, m.inlineTarget);
      }
    } else {
      if (inline.named) markScopeNode(scopeId, inline.nodeId);
      for (const p of inline.predicates) {
        for (const attr of p.attrs) markScopeNode(scopeId, attr.attrNodeId);
        markScopeNode(scopeId, p.endId);
        collectInlineParticipants(scopeId, p.inlineTarget);
      }
    }
  };

  for (const pair of resolved.pairs.values()) {
    if (pair.alias !== undefined) {
      markScopeNode(pair.scopeId, pair.beginTargetId);
      markScopeNode(pair.scopeId, pair.endTargetId);
      for (const attr of pair.attrs) markScopeNode(pair.scopeId, attr.attrNodeId);
      continue;
    }
    if (humanized.consumedPairIds.has(pair.element.id)) continue;
    const vEdge = humanized.edgesByPairId.get(pair.element.id);
    if (vEdge === undefined) continue;
    markScopeNode(vEdge.scopeId, vEdge.beginId);
    markScopeNode(vEdge.scopeId, vEdge.endId);
    for (const attr of vEdge.attrs) markScopeNode(vEdge.scopeId, attr.attrNodeId);
    collectInlineParticipants(vEdge.scopeId, vEdge.inlineTarget);
  }

  const refOf = (targetId: string): string => {
    const node = resolved.nodes.get(targetId);
    if (node !== undefined) return node.scsId;
    const contour = resolved.contours.get(targetId);
    if (contour !== undefined) return contour.scsId;
    const pair = resolved.pairs.get(targetId);
    if (pair !== undefined && pair.alias !== undefined) return pair.alias;
    throw new Error(`SCs writer: element "${targetId}" cannot be referenced`);
  };

  // Global type deduplication + explicit `nrel_main_idtf` pre-scan (before consumed tag arcs disappear).
  const emittedTypeDecl = new Set<string>();
  const emittedMainIdtf = new Set<string>();
  const emittedLinkIds = new Set<string>();
  const mainIdtfKey = (scopeId: string, scsId: string, text: string, lang = ''): string =>
    `${scopeId}\0${scsId}\0${text}\0${lang}`;

  const hasConstMainIdtfAttr = (pair: ResolvedPair): boolean => {
    if (pair.attrs.some((a) => !a.isVar && resolved.nodes.get(a.attrNodeId)?.scsId === 'nrel_main_idtf')) {
      return true;
    }
    for (const other of resolved.pairs.values()) {
      if (
        other.endTargetId === pair.element.id &&
        other.connector === '->' &&
        resolved.nodes.get(other.beginTargetId)?.scsId === 'nrel_main_idtf'
      ) {
        return true;
      }
    }
    return false;
  };

  for (const p of resolved.pairs.values()) {
    if (p.connector !== '=>' || !hasConstMainIdtfAttr(p)) continue;
    const endNode = resolved.nodes.get(p.endTargetId);
    if (endNode === undefined || !endNode.isLink) continue;
    const targetScsId = refOf(p.beginTargetId);
    const text = endNode.element.content.data;
    emittedMainIdtf.add(mainIdtfKey(p.scopeId, targetScsId, text));
    for (const langArc of resolved.pairs.values()) {
      if (
        langArc.scopeId === p.scopeId &&
        langArc.endTargetId === endNode.element.id &&
        langArc.connector === '->' &&
        langArc.attrs.length === 0
      ) {
        const langNode = resolved.nodes.get(langArc.beginTargetId);
        if (langNode !== undefined) {
          emittedMainIdtf.add(mainIdtfKey(p.scopeId, targetScsId, text, langNode.scsId));
        }
      }
    }
  }

  const formatAttrSuffix = (attrs: readonly ResolvedPairAttr[]): string => {
    if (attrs.length === 0) return '';
    return ' ' + attrs.map((a) => `${refOf(a.attrNodeId)}${a.isVar ? '::' : ':'}`).join(' ');
  };

  const formatLinkContent = (node: ResolvedNode): string => {
    const { literal, warning } = formatScsContent(node.element.content, node.constancy);
    if (warning !== undefined && !emittedLinkIds.has(node.element.id)) {
      emittedLinkIds.add(node.element.id);
      warnings.push(warning);
    }
    return literal;
  };

  const renderInline = (inline: InlineTarget, targetPad: string): string => {
    if (inline.kind === 'link') {
      const linkNode = resolved.nodes.get(inline.nodeId)!;
      const literal = formatLinkContent(linkNode);
      if (inline.tagNodeIds.length === 0) return literal;
      const tags = inline.tagNodeIds.map((id) => `<- ${refOf(id)};;`).join(' ');
      return `${literal} (* ${tags} *)`;
    }
    if (inline.kind === 'set') {
      const memberLines = inline.members.map((m, idx) => {
        const attrPart =
          m.attrs.length > 0 ? m.attrs.map((a) => `${refOf(a.attrNodeId)}${a.isVar ? '::' : ':'} `).join('') : '';
        const val =
          m.inlineTarget !== undefined ? renderInline(m.inlineTarget, `${targetPad}${indent}`) : refOf(m.targetId);
        const sep = idx < inline.members.length - 1 ? ';' : '';
        return `${targetPad}${indent}${attrPart}${val}${sep}`;
      });
      return `{\n${memberLines.join('\n')}\n${targetPad}}`;
    }
    const innerPad = `${targetPad}${indent}`;
    const preds = inline.predicates.map(edgeToPredicate);
    const bodyLines = formatPredicatesBody(preds, innerPad);
    const prefix = inline.named ? refOf(inline.nodeId) : '...';
    return `${prefix}\n${targetPad}(*\n${bodyLines.join('\n')}\n${targetPad}*)`;
  };

  const edgeToPredicate = (edge: VirtualEdge): PredicateEntry => ({
    header: `${edge.connector}${formatAttrSuffix(edge.attrs)}`,
    renderTarget: (targetPad: string) =>
      edge.inlineTarget !== undefined ? renderInline(edge.inlineTarget, targetPad) : refOf(edge.endId),
  });

  /** Canonical header priority: node keynode (`<- sc_*`), then `=> nrel_main_idtf:`, `=> nrel_idtf:`, then others. */
  const headerPriority = (header: string): number => {
    if (header === '<-') return 0;
    if (header === '=> nrel_main_idtf:') return 1;
    if (header === '=> nrel_idtf:') return 2;
    return 3;
  };

  /** Groups predicates with the same header into `;`-separated target lists, prioritizing keynode & idtfs. */
  const groupPredicatesByHeader = (
    predicates: readonly PredicateEntry[],
  ): { header: string; renderers: ((targetPad: string) => string)[] }[] => {
    const groups: { header: string; renderers: ((targetPad: string) => string)[] }[] = [];
    const indexByHeader = new Map<string, number>();
    for (const pred of predicates) {
      let idx = indexByHeader.get(pred.header);
      if (idx === undefined) {
        idx = groups.length;
        indexByHeader.set(pred.header, idx);
        groups.push({ header: pred.header, renderers: [] });
      }
      groups[idx]!.renderers.push(pred.renderTarget);
    }
    return groups.sort((a, b) => headerPriority(a.header) - headerPriority(b.header));
  };

  /** Formats predicates inside `(* ... *)` (ending in `;;` at `pad`). */
  const formatPredicatesBody = (predicates: readonly PredicateEntry[], pad: string): string[] => {
    const groups = groupPredicatesByHeader(predicates);
    const out: string[] = [];
    for (const group of groups) {
      if (group.renderers.length === 1) {
        out.push(`${pad}${group.header} ${group.renderers[0]!(pad)};;`);
      } else {
        out.push(`${pad}${group.header}`);
        for (let i = 0; i < group.renderers.length; i++) {
          const term = i === group.renderers.length - 1 ? ';;' : ';';
          out.push(`${pad}${indent}${group.renderers[i]!(`${pad}${indent}`)}${term}`);
        }
      }
    }
    return out;
  };

  const emitSubjectStatement = (
    subject: string,
    predicates: readonly PredicateEntry[],
    pad: string,
    lines: string[],
  ): void => {
    if (predicates.length === 0) return;
    const groups = groupPredicatesByHeader(predicates);

    if (groups.length === 1) {
      const only = groups[0]!;
      if (only.renderers.length === 1) {
        lines.push(`${pad}${subject} ${only.header} ${only.renderers[0]!(pad)};;`);
        return;
      }
      lines.push(`${pad}${subject} ${only.header}`);
      for (let i = 0; i < only.renderers.length; i++) {
        const term = i === only.renderers.length - 1 ? ';;' : ';';
        lines.push(`${pad}${indent}${only.renderers[i]!(`${pad}${indent}`)}${term}`);
      }
      return;
    }

    lines.push(`${pad}${subject}`);
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const group = groups[gIdx]!;
      const isLastGroup = gIdx === groups.length - 1;
      const groupTerm = isLastGroup ? ';;' : ';';
      if (group.renderers.length === 1) {
        lines.push(`${pad}${indent}${group.header} ${group.renderers[0]!(`${pad}${indent}`)}${groupTerm}`);
      } else {
        lines.push(`${pad}${indent}${group.header}`);
        for (let tIdx = 0; tIdx < group.renderers.length; tIdx++) {
          const term = tIdx === group.renderers.length - 1 ? groupTerm : ';';
          lines.push(`${pad}${indent}${indent}${group.renderers[tIdx]!(`${pad}${indent}${indent}`)}${term}`);
        }
      }
    }
  };

  const buildMainIdtfPredicates = (
    scopeId: string,
    scsId: string,
    entries: readonly ResolvedMainIdtf[],
  ): PredicateEntry[] => {
    const result: PredicateEntry[] = [];
    for (const entry of entries) {
      const key = mainIdtfKey(scopeId, scsId, entry.text, entry.lang);
      if (emittedMainIdtf.has(key)) continue;
      emittedMainIdtf.add(key);
      const body = `[${escapeScsContent(entry.text)}]`;
      const target = entry.lang !== undefined ? `${body} (* <- ${entry.lang};; *)` : body;
      result.push({ header: '=> nrel_main_idtf:', renderTarget: () => target });
    }
    return result;
  };

  const inlineContainsPairAlias = (inline: InlineTarget | undefined): boolean => {
    if (inline === undefined) return false;
    if (inline.kind === 'link') return false;
    if (inline.kind === 'set') {
      return inline.members.some((m) => resolved.pairs.has(m.targetId) || inlineContainsPairAlias(m.inlineTarget));
    }
    return inline.predicates.some((p) => resolved.pairs.has(p.endId) || inlineContainsPairAlias(p.inlineTarget));
  };

  const edgeDependsOnPairAlias = (edge: VirtualEdge): boolean =>
    resolved.pairs.has(edge.beginId) || resolved.pairs.has(edge.endId) || inlineContainsPairAlias(edge.inlineTarget);

  const emitAliasedPair = (pair: ResolvedPair, pad: string, lines: string[]): void => {
    const begin = refOf(pair.beginTargetId);
    const end = refOf(pair.endTargetId);
    lines.push(`${pad}${pair.alias} = (${begin} ${pair.connector}${formatAttrSuffix(pair.attrs)} ${end});;`);
    if (emitMainIdtf && pair.mainIdtfs.length > 0) {
      const preds = buildMainIdtfPredicates(pair.scopeId, pair.alias!, pair.mainIdtfs);
      emitSubjectStatement(pair.alias!, preds, pad, lines);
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
      emitSubjectStatement(subj, bySubject.get(subj)!.map(edgeToPredicate), pad, lines);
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
        if (!edgeDependsOnPairAlias(edge)) {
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
        node.mainIdtfs.some((entry) => !emittedMainIdtf.has(mainIdtfKey(scopeId, node.scsId, entry.text, entry.lang)));

      if (node.isLink) {
        targetLines.push(`${pad}${node.scsId} = ${formatLinkContent(node)};;`);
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
        predicates.push(...buildMainIdtfPredicates(scopeId, node.scsId, node.mainIdtfs));
      }
      for (const edge of outgoingSafe) predicates.push(edgeToPredicate(edge));

      emitSubjectStatement(node.scsId, predicates, pad, targetLines);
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
        contourPredicates.push(...buildMainIdtfPredicates(scopeId, contour.scsId, contour.mainIdtfs));
      }
      for (const edge of safeEdgesByContourId.get(contourId) ?? []) {
        contourPredicates.push(edgeToPredicate(edge));
      }
      emitSubjectStatement(contour.scsId, contourPredicates, pad, lines);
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
  return { text: lines.length > 0 ? `${lines.join('\n')}\n` : '', warnings };
}
