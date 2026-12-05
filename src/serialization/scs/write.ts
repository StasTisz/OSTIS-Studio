/*
 * Generates humanized level-4 SCs text from an SCg document using `resolveDocumentForScs`:
 * multilingual `nrel_main_idtf` sentences with `(* <- lang_*;; *)`, folded attribute arcs
 * (`a => attr: b;;`), subject grouping via `;`, and topological `@pair_N` declaration order.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument } from '../../core/model.ts';
import { escapeScsContent, formatScsContent } from './mapping.ts';
import { resolveDocumentForScs, type ResolvedMainIdtf, type ResolvedPair, type ResolvedPairAttr } from './resolve.ts';

export interface ScsWriteOptions {
  /** Emit `=> nrel_main_idtf: [...];;` for elements carrying `mainIdtfs` or fallback identifiers. Default: true. */
  emitMainIdtf?: boolean;
  /** Indentation string inside contours and grouped `;` predicate lists. Default: two spaces. */
  indent?: string;
}

export interface ScsWriteResult {
  text: string;
  warnings: string[];
}

export function writeScs(doc: ScgDocument, options: ScsWriteOptions = {}): ScsWriteResult {
  const emitMainIdtf = options.emitMainIdtf ?? true;
  const indent = options.indent ?? '  ';
  const resolved = resolveDocumentForScs(doc);
  const warnings = [...resolved.warnings];

  // Nodes referenced as endpoints or folded attributes are implicitly created by pair sentences.
  const participatingNodes = new Set<string>();
  for (const pair of resolved.pairs.values()) {
    for (const target of [pair.beginTargetId, pair.endTargetId]) {
      if (resolved.nodes.has(target)) participatingNodes.add(target);
    }
    for (const attr of pair.attrs) {
      if (resolved.nodes.has(attr.attrNodeId)) participatingNodes.add(attr.attrNodeId);
    }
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

  // Deduplicate repeated declarations and explicit vs synthetic `nrel_main_idtf` triples.
  const emittedTypeDecl = new Set<string>();
  const emittedMainIdtf = new Set<string>();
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

  const emitTypeDecl = (scopeId: string, scsId: string, keynode: string, pad: string, lines: string[]): void => {
    const key = `${scopeId}\0${scsId}\0${keynode}`;
    if (emittedTypeDecl.has(key)) return;
    emittedTypeDecl.add(key);
    lines.push(`${pad}${scsId} <- ${keynode};;`);
  };

  const emitGroupedPredicates = (
    subject: string,
    predicates: readonly string[],
    pad: string,
    lines: string[],
  ): void => {
    if (predicates.length === 0) return;
    if (predicates.length === 1) {
      lines.push(`${pad}${subject} ${predicates[0]};;`);
      return;
    }
    lines.push(`${pad}${subject}`);
    for (let i = 0; i < predicates.length; i++) {
      const terminator = i === predicates.length - 1 ? ';;' : ';';
      lines.push(`${pad}${indent}${predicates[i]}${terminator}`);
    }
  };

  const emitMainIdtfs = (
    scopeId: string,
    scsId: string,
    entries: readonly ResolvedMainIdtf[],
    pad: string,
    lines: string[],
  ): void => {
    const predicates: string[] = [];
    for (const entry of entries) {
      const key = mainIdtfKey(scopeId, scsId, entry.text, entry.lang);
      if (emittedMainIdtf.has(key)) continue;
      emittedMainIdtf.add(key);
      const body = `[${escapeScsContent(entry.text)}]`;
      predicates.push(
        entry.lang !== undefined ? `=> nrel_main_idtf: ${body} (* <- ${entry.lang};; *)` : `=> nrel_main_idtf: ${body}`,
      );
    }
    emitGroupedPredicates(scsId, predicates, pad, lines);
  };

  const formatAttrSuffix = (attrs: readonly ResolvedPairAttr[]): string => {
    if (attrs.length === 0) return '';
    return ' ' + attrs.map((a) => `${refOf(a.attrNodeId)}${a.isVar ? '::' : ':'}`).join(' ');
  };

  const emitPairBlock = (pairIds: readonly string[], pad: string, lines: string[]): void => {
    const unaliasedBySubject = new Map<string, string[]>();
    const subjectOrder: string[] = [];

    for (const pairId of pairIds) {
      const pair = resolved.pairs.get(pairId);
      if (pair === undefined) continue;
      const begin = refOf(pair.beginTargetId);
      const end = refOf(pair.endTargetId);
      const predicate = `${pair.connector}${formatAttrSuffix(pair.attrs)} ${end}`;

      if (pair.alias !== undefined) {
        lines.push(`${pad}${pair.alias} = (${begin} ${predicate});;`);
        if (emitMainIdtf && pair.mainIdtfs.length > 0) {
          emitMainIdtfs(pair.scopeId, pair.alias, pair.mainIdtfs, pad, lines);
        }
      } else {
        let list = unaliasedBySubject.get(begin);
        if (list === undefined) {
          list = [];
          unaliasedBySubject.set(begin, list);
          subjectOrder.push(begin);
        }
        list.push(predicate);
      }
    }

    for (const subject of subjectOrder) {
      const predicates = unaliasedBySubject.get(subject);
      if (predicates !== undefined) {
        emitGroupedPredicates(subject, predicates, pad, lines);
      }
    }
  };

  const emitScope = (scopeId: string, depth: number, lines: string[]): void => {
    const pad = indent.repeat(depth);
    const scope = resolved.scopes.get(scopeId);
    if (scope === undefined) return;

    // Block A — nodes.
    for (const nodeId of scope.nodeIds) {
      const node = resolved.nodes.get(nodeId);
      if (node === undefined) continue;
      if (node.isLink) {
        const { literal, warning } = formatScsContent(node.element.content, node.constancy);
        if (warning !== undefined) warnings.push(warning);
        lines.push(`${pad}${node.scsId} = ${literal};;`);
        if (node.keynode === 'sc_link_class' || node.keynode === 'sc_node_class') {
          emitTypeDecl(scopeId, node.scsId, 'sc_link_class', pad, lines);
        } else if (node.keynode !== 'sc_link' && node.keynode !== 'sc_node') {
          warnings.push(
            `Node "${node.element.id}": sc-link cannot also have node type "${node.keynode}" in sc-machine 0.10; exported as sc-link`,
          );
        }
        if (emitMainIdtf && node.mainIdtfs.length > 0) {
          emitMainIdtfs(scopeId, node.scsId, node.mainIdtfs, pad, lines);
        }
      } else {
        const needsType =
          node.keynode !== 'sc_node' ||
          (!participatingNodes.has(node.element.id) && !(emitMainIdtf && node.mainIdtfs.length > 0));
        if (needsType) emitTypeDecl(scopeId, node.scsId, node.keynode, pad, lines);
        if (emitMainIdtf && node.mainIdtfs.length > 0) {
          emitMainIdtfs(scopeId, node.scsId, node.mainIdtfs, pad, lines);
        }
      }
    }

    // Block B — pairs that must be declared before the child contours.
    emitPairBlock(scope.pairsBeforeContours, pad, lines);

    // Block C — contours.
    for (const contourId of scope.contourIds) {
      const contour = resolved.contours.get(contourId);
      if (contour === undefined) continue;
      if (emitMainIdtf && contour.mainIdtfs.length > 0) {
        emitMainIdtfs(scopeId, contour.scsId, contour.mainIdtfs, pad, lines);
      }
      const inner: string[] = [];
      emitScope(contour.element.id, depth + 1, inner);
      if (inner.length === 0) lines.push(`${pad}${contour.scsId} = [* *];;`);
      else {
        lines.push(`${pad}${contour.scsId} = [*`);
        lines.push(...inner);
        lines.push(`${pad}*];;`);
      }
    }

    // Block D — remaining pairs.
    emitPairBlock(scope.pairsAfterContours, pad, lines);
  };

  const lines: string[] = [];
  emitScope(NO_PARENT, 0, lines);
  return { text: lines.length > 0 ? `${lines.join('\n')}\n` : '', warnings };
}
