/*
 * Generates SCs text from an SCg document, on top of the resolver (Task 1.2).
 *
 * Emission per scope: nodes → pairs that must precede contours → contours (recursively) →
 * remaining pairs. The sentence shapes and the declaration deduplication follow the plan
 * in `plans/2026-11-28-headless-scs-and-history.md` (Task 1.3).
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgDocument } from '../../core/model.ts';
import { escapeScsContent, formatScsContent } from './mapping.ts';
import { resolveDocumentForScs, type ResolvedPair } from './resolve.ts';

export interface ScsWriteOptions {
  /** Emit `=> nrel_main_idtf: [...];;` for elements whose idtf cannot be used as ID_SYSTEM. Default: true. */
  emitMainIdtf?: boolean;
  /** Indentation string inside contours. Default: two spaces. */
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

  // Nodes used by at least one pair: the pair sentence creates them implicitly as
  // sc_node, so they do not need an explicit type declaration.
  const participatingNodes = new Set<string>();
  for (const pair of resolved.pairs.values()) {
    for (const target of [pair.beginTargetId, pair.endTargetId]) {
      if (resolved.nodes.has(target)) participatingNodes.add(target);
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

  // Two documents elements can share a name (the resolver allows duplicate valid idtfs),
  // so repeated declarations for the same target are emitted once.
  const emittedTypeDecl = new Set<string>();
  const emittedMainIdtf = new Set<string>();
  const emitTypeDecl = (scopeId: string, scsId: string, keynode: string, pad: string, lines: string[]): void => {
    const key = `${scopeId}\0${scsId}\0${keynode}`;
    if (emittedTypeDecl.has(key)) return;
    emittedTypeDecl.add(key);
    lines.push(`${pad}${scsId} <- ${keynode};;`);
  };
  const emitMainIdtfLine = (scopeId: string, scsId: string, mainIdtf: string, pad: string, lines: string[]): void => {
    const key = `${scopeId}\0${scsId}\0${mainIdtf}`;
    if (emittedMainIdtf.has(key)) return;
    emittedMainIdtf.add(key);
    lines.push(`${pad}${scsId} => nrel_main_idtf: [${escapeScsContent(mainIdtf)}];;`);
  };

  const emitPair = (pair: ResolvedPair, pad: string, lines: string[]): void => {
    const begin = refOf(pair.beginTargetId);
    const end = refOf(pair.endTargetId);
    if (pair.alias !== undefined) {
      lines.push(`${pad}${pair.alias} = (${begin} ${pair.connector} ${end});;`);
      if (emitMainIdtf && pair.mainIdtf !== undefined) {
        lines.push(`${pad}${pair.alias} => nrel_main_idtf: [${escapeScsContent(pair.mainIdtf)}];;`);
      }
    } else {
      lines.push(`${pad}${begin} ${pair.connector} ${end};;`);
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
        if (emitMainIdtf && node.mainIdtf !== undefined)
          emitMainIdtfLine(scopeId, node.scsId, node.mainIdtf, pad, lines);
      } else {
        const needsType =
          node.keynode !== 'sc_node' ||
          (!participatingNodes.has(node.element.id) && !(emitMainIdtf && node.mainIdtf !== undefined));
        if (needsType) emitTypeDecl(scopeId, node.scsId, node.keynode, pad, lines);
        if (emitMainIdtf && node.mainIdtf !== undefined)
          emitMainIdtfLine(scopeId, node.scsId, node.mainIdtf, pad, lines);
      }
    }

    // Block B — pairs that must be declared before the child contours.
    for (const pairId of scope.pairsBeforeContours) {
      const pair = resolved.pairs.get(pairId);
      if (pair !== undefined) emitPair(pair, pad, lines);
    }

    // Block C — contours.
    for (const contourId of scope.contourIds) {
      const contour = resolved.contours.get(contourId);
      if (contour === undefined) continue;
      if (emitMainIdtf && contour.mainIdtf !== undefined) {
        emitMainIdtfLine(scopeId, contour.scsId, contour.mainIdtf, pad, lines);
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
    for (const pairId of scope.pairsAfterContours) {
      const pair = resolved.pairs.get(pairId);
      if (pair !== undefined) emitPair(pair, pad, lines);
    }
  };

  const lines: string[] = [];
  emitScope(NO_PARENT, 0, lines);
  return { text: lines.length > 0 ? `${lines.join('\n')}\n` : '', warnings };
}
