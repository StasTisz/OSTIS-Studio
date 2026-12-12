/*
 * Formatting and predicate-grouping helpers for the SCs 0.10 level-4 writer:
 * participating-node tracking, pre-scanned `nrel_main_idtf` deduplication,
 * inline `sc-link` / `{ ... }` set / `(* ... *)` helper rendering, and `;` statement layout.
 */

import type { HumanizedScsPlan, InlineTarget, VirtualEdge } from './humanize.ts';
import { escapeScsContent, formatScsContent } from './mapping.ts';
import type { ResolvedMainIdtf, ResolvedNode, ResolvedPair, ResolvedPairAttr, ResolvedScsDocument } from './resolve.ts';

/** Formatted connector/attribute header paired with a lazy indented target renderer. */
export interface PredicateEntry {
  readonly header: string;
  readonly renderTarget: (targetPad: string) => string;
}

/** Shared formatting state passed across SCs statement, link, and inline block renderers. */
export interface ScsFormatContext {
  readonly resolved: ResolvedScsDocument;
  readonly indent: string;
  readonly warnings: string[];
  readonly emittedMainIdtf: Set<string>;
  readonly emittedLinkIds: Set<string>;
  readonly refOf: (targetId: string) => string;
}

/** Builds the deduplication key preventing duplicate `=> nrel_main_idtf:` sentences in one scope. */
export function mainIdtfKey(scopeId: string, scsId: string, text: string, lang = ''): string {
  return `${scopeId}\0${scsId}\0${text}\0${lang}`;
}

/** Collects all node ids actively mentioned anywhere in non-consumed pairs or inlined trees. */
export function collectParticipatingNodes(
  resolved: ResolvedScsDocument,
  humanized: HumanizedScsPlan,
): {
  participatingNodesGlobal: Set<string>;
  participatingNodesInScope: Map<string, Set<string>>;
} {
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

  return { participatingNodesGlobal, participatingNodesInScope };
}

/** Pre-scans explicit `nrel_main_idtf` pairs (before consumed tag arcs disappear) to prevent duplicate output. */
export function collectPreEmittedMainIdtfs(
  resolved: ResolvedScsDocument,
  refOf: (targetId: string) => string,
): Set<string> {
  const emittedMainIdtf = new Set<string>();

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

  return emittedMainIdtf;
}

/** Formats level-4 attribute tokens (` attr1: attr2::`) appended after an SCs connector. */
export function formatAttrSuffix(attrs: readonly ResolvedPairAttr[], refOf: (targetId: string) => string): string {
  if (attrs.length === 0) return '';
  return ' ' + attrs.map((a) => `${refOf(a.attrNodeId)}${a.isVar ? '::' : ':'}`).join(' ');
}

/** Formats a resolved `sc-link` node's payload literal, emitting any downgrade warning at most once per node. */
export function formatLinkContent(ctx: ScsFormatContext, node: ResolvedNode): string {
  const { literal, warning } = formatScsContent(node.element.content, node.constancy);
  if (warning !== undefined && !ctx.emittedLinkIds.has(node.element.id)) {
    ctx.emittedLinkIds.add(node.element.id);
    ctx.warnings.push(warning);
  }
  return literal;
}

/** Renders an inlined `sc-link`, `{ ... }` set, or `(* ... *)` internal sentence block at `targetPad`. */
export function renderInline(ctx: ScsFormatContext, inline: InlineTarget, targetPad: string): string {
  if (inline.kind === 'link') {
    const linkNode = ctx.resolved.nodes.get(inline.nodeId)!;
    const literal = formatLinkContent(ctx, linkNode);
    if (inline.tagNodeIds.length === 0) return literal;
    const tags = inline.tagNodeIds.map((id) => `<- ${ctx.refOf(id)};;`).join(' ');
    return `${literal} (* ${tags} *)`;
  }
  if (inline.kind === 'set') {
    const memberLines = inline.members.map((m, idx) => {
      const attrPart =
        m.attrs.length > 0 ? m.attrs.map((a) => `${ctx.refOf(a.attrNodeId)}${a.isVar ? '::' : ':'} `).join('') : '';
      const val =
        m.inlineTarget !== undefined
          ? renderInline(ctx, m.inlineTarget, `${targetPad}${ctx.indent}`)
          : ctx.refOf(m.targetId);
      const sep = idx < inline.members.length - 1 ? ';' : '';
      return `${targetPad}${ctx.indent}${attrPart}${val}${sep}`;
    });
    return `{\n${memberLines.join('\n')}\n${targetPad}}`;
  }
  const innerPad = `${targetPad}${ctx.indent}`;
  const helperNode = inline.named ? ctx.resolved.nodes.get(inline.nodeId) : undefined;
  const mainPreds =
    helperNode !== undefined && helperNode.mainIdtfs.length > 0
      ? buildMainIdtfPredicates(ctx, helperNode.scopeId, helperNode.scsId, helperNode.mainIdtfs)
      : [];
  const preds = [...mainPreds, ...inline.predicates.map((edge) => edgeToPredicate(ctx, edge))];
  const bodyLines = formatPredicatesBody(preds, innerPad, ctx.indent);
  const prefix = inline.named ? ctx.refOf(inline.nodeId) : '...';
  return `${prefix}\n${targetPad}(*\n${bodyLines.join('\n')}\n${targetPad}*)`;
}

/** Converts a humanized `VirtualEdge` into a grouped `PredicateEntry`. */
export function edgeToPredicate(ctx: ScsFormatContext, edge: VirtualEdge): PredicateEntry {
  return {
    header: `${edge.connector}${formatAttrSuffix(edge.attrs, ctx.refOf)}`,
    renderTarget: (targetPad: string) =>
      edge.inlineTarget !== undefined ? renderInline(ctx, edge.inlineTarget, targetPad) : ctx.refOf(edge.endId),
  };
}

/** Canonical header priority: node keynode (`<- sc_*`), then `=> nrel_main_idtf:`, `=> nrel_idtf:`, then others. */
export function headerPriority(header: string): number {
  if (header === '<-') return 0;
  if (header === '=> nrel_main_idtf:') return 1;
  if (header === '=> nrel_idtf:') return 2;
  return 3;
}

/** Groups predicates with the same header into `;`-separated target lists, prioritizing keynode & idtfs. */
export function groupPredicatesByHeader(
  predicates: readonly PredicateEntry[],
): { header: string; renderers: ((targetPad: string) => string)[] }[] {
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
}

/** Formats predicates inside `(* ... *)` (ending in `;;` at `pad`). */
export function formatPredicatesBody(predicates: readonly PredicateEntry[], pad: string, indent: string): string[] {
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
}

/** Emits one multi-predicate SCs sentence (`subject header target; ...;;`) into `lines`. */
export function emitSubjectStatement(
  subject: string,
  predicates: readonly PredicateEntry[],
  pad: string,
  indent: string,
  lines: string[],
): void {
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
}

/** Builds deduplicated `=> nrel_main_idtf:` predicate entries for a node or contour. */
export function buildMainIdtfPredicates(
  ctx: ScsFormatContext,
  scopeId: string,
  scsId: string,
  entries: readonly ResolvedMainIdtf[],
): PredicateEntry[] {
  const result: PredicateEntry[] = [];
  for (const entry of entries) {
    const key = mainIdtfKey(scopeId, scsId, entry.text, entry.lang);
    if (ctx.emittedMainIdtf.has(key)) continue;
    ctx.emittedMainIdtf.add(key);
    const body = `[${escapeScsContent(entry.text)}]`;
    const target = entry.lang !== undefined ? `${body} (* <- ${entry.lang};; *)` : body;
    result.push({ header: '=> nrel_main_idtf:', renderTarget: () => target });
  }
  return result;
}

/** True when `inline` recursively references any pair ID (requiring prior `@pair_N` alias emission). */
export function inlineContainsPairAlias(resolved: ResolvedScsDocument, inline: InlineTarget | undefined): boolean {
  if (inline === undefined || inline.kind === 'link') return false;
  if (inline.kind === 'set') {
    return inline.members.some(
      (m) => resolved.pairs.has(m.targetId) || inlineContainsPairAlias(resolved, m.inlineTarget),
    );
  }
  return inline.predicates.some(
    (p) => resolved.pairs.has(p.endId) || inlineContainsPairAlias(resolved, p.inlineTarget),
  );
}

/** True when `edge` or its inlined subtree references a pair alias and must be emitted after aliased pairs. */
export function edgeDependsOnPairAlias(resolved: ResolvedScsDocument, edge: VirtualEdge): boolean {
  return (
    resolved.pairs.has(edge.beginId) ||
    resolved.pairs.has(edge.endId) ||
    inlineContainsPairAlias(resolved, edge.inlineTarget)
  );
}
