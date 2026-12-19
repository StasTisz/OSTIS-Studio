/*
 * Pass 4 of SCs level-4 humanization: folds named single-owner subordinate structures
 * (`name (* ... *)`) bottom-up across three canonical OSTIS patterns:
 * - Case A: single attributed incoming host + outgoing predicates (e.g. `definitional_domain_of_*`);
 * - Case B: single attributed outgoing `=>` host + `->` members (e.g. `subdividing_of_*`);
 * - Case C: single unattributed class tag + attributed `->` host + `=>`/`<=` predicates.
 */

import type { HumanizeState, InlineTarget, VirtualEdge } from './humanize.ts';
import type { ResolvedNode } from './resolve.ts';

const REVERSE_CONNECTOR: Readonly<Record<string, string>> = {
  '=>': '<=',
  '_=>': '<=_',
  '<=>': '<=>',
  '_<=>': '_<=>',
  '->': '<-',
};

/** Callback seam injected by `humanize.ts` so subordinate-block folding reuses core cycle and commit helpers. */
export interface SubordinateFoldHelpers {
  hasAliasedIncident(state: HumanizeState, nodeId: string): boolean;
  activeIncidentEdges(state: HumanizeState, nodeId: string): { incoming: VirtualEdge[]; outgoing: VirtualEdge[] };
  wouldExceedInlineDepth(state: HumanizeState, consumed: readonly VirtualEdge[]): boolean;
  isCycleIfInlined(state: HumanizeState, helperId: string, initialBeginId: string, skipPairId?: string): boolean;
  rewireEdge(state: HumanizeState, edge: VirtualEdge, newBeginId: string, newEndId: string, newConnector: string): void;
  commitInlineTarget(
    state: HumanizeState,
    nodeId: string,
    host: VirtualEdge,
    consumed: readonly VirtualEdge[],
    inline: InlineTarget,
  ): void;
}

function isMainIdtfAttr(state: HumanizeState, edge: VirtualEdge): boolean {
  return edge.attrs.some((a) => {
    const scsId = state.resolved.nodes.get(a.attrNodeId)?.scsId;
    return scsId === 'nrel_main_idtf' || scsId === 'nrel_idtf';
  });
}

function tryFoldIncomingSubordinate(
  state: HumanizeState,
  helpers: SubordinateFoldHelpers,
  id: string,
  incoming: readonly VirtualEdge[],
  outgoing: readonly VirtualEdge[],
): boolean {
  if (incoming.length !== 1 || outgoing.length < 1) return false;
  const host = incoming[0]!;
  if (host.attrs.length === 0 || host.inlineTarget !== undefined) return false;
  if (helpers.wouldExceedInlineDepth(state, outgoing)) return false;
  if (helpers.isCycleIfInlined(state, id, host.beginId)) return false;
  helpers.commitInlineTarget(state, id, host, outgoing, {
    kind: 'helper',
    nodeId: id,
    named: true,
    predicates: outgoing,
  });
  return true;
}

function tryFoldReverseSetSubordinate(
  state: HumanizeState,
  helpers: SubordinateFoldHelpers,
  id: string,
  incoming: readonly VirtualEdge[],
  outgoing: readonly VirtualEdge[],
): boolean {
  if (incoming.length !== 0 || outgoing.length < 2) return false;
  const hostCandidates = outgoing.filter(
    (e) => e.connector === '=>' && e.attrs.length > 0 && e.inlineTarget === undefined && !isMainIdtfAttr(state, e),
  );
  if (hostCandidates.length !== 1) return false;
  const host = hostCandidates[0]!;
  const others = outgoing.filter((e) => e !== host);
  if (
    !others.every((e) => e.connector === '->') ||
    helpers.wouldExceedInlineDepth(state, others) ||
    helpers.isCycleIfInlined(state, id, host.endId, host.pairId)
  ) {
    return false;
  }
  helpers.rewireEdge(state, host, host.endId, id, REVERSE_CONNECTOR['=>']!);
  helpers.commitInlineTarget(state, id, host, others, { kind: 'helper', nodeId: id, named: true, predicates: others });
  return true;
}

function tryFoldClassifiedSubordinate(
  state: HumanizeState,
  helpers: SubordinateFoldHelpers,
  id: string,
  incoming: readonly VirtualEdge[],
  outgoing: readonly VirtualEdge[],
): boolean {
  if (incoming.length !== 1 || outgoing.length < 2) return false;
  const clsTag = incoming[0]!;
  const clsNode = state.resolved.nodes.get(clsTag.beginId);
  const clsValid =
    clsTag.connector === '->' &&
    clsTag.attrs.length === 0 &&
    clsTag.inlineTarget === undefined &&
    clsNode !== undefined &&
    !clsNode.isLink;
  if (!clsValid) return false;

  const hostCandidates = outgoing.filter(
    (e) => e.connector === '->' && e.attrs.length > 0 && e.inlineTarget === undefined && !isMainIdtfAttr(state, e),
  );
  if (hostCandidates.length !== 1) return false;
  const host = hostCandidates[0]!;
  const others = outgoing.filter((e) => e !== host);
  const predicates = [clsTag, ...others];
  if (
    !others.every((e) => e.connector === '=>' || e.connector === '<=') ||
    host.endId === clsTag.beginId ||
    helpers.wouldExceedInlineDepth(state, predicates) ||
    helpers.isCycleIfInlined(state, id, host.endId, host.pairId)
  ) {
    return false;
  }

  helpers.rewireEdge(state, clsTag, id, clsNode.element.id, REVERSE_CONNECTOR['->']!);
  helpers.rewireEdge(state, host, host.endId, id, REVERSE_CONNECTOR['->']!);
  helpers.commitInlineTarget(state, id, host, predicates, { kind: 'helper', nodeId: id, named: true, predicates });
  return true;
}

function isFoldableNamedNode(state: HumanizeState, helpers: SubordinateFoldHelpers, node: ResolvedNode): boolean {
  const id = node.element.id;
  return (
    !state.inlinedNodeIds.has(id) &&
    !state.pinnedNodeIds.has(id) &&
    !node.isLink &&
    node.keynode === 'sc_node' &&
    node.constancy === 'const' &&
    node.element.systemIdtf !== '' &&
    !/^\.\._?node_\d+$/.test(node.element.systemIdtf) &&
    !helpers.hasAliasedIncident(state, id)
  );
}

/** Pass 4 — Fold named single-owner subordinate `(* ... *)` blocks bottom-up (up to 3 iterations). */
export function foldNamedSubordinateBlocks(state: HumanizeState, helpers: SubordinateFoldHelpers): void {
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const node of state.resolved.nodes.values()) {
      if (!isFoldableNamedNode(state, helpers, node)) continue;
      const id = node.element.id;
      const { incoming, outgoing } = helpers.activeIncidentEdges(state, id);
      if (
        incoming.some((e) => e.scopeId !== node.scopeId || e.beginId === id) ||
        outgoing.some((e) => e.scopeId !== node.scopeId || e.endId === id)
      ) {
        continue;
      }
      if (
        tryFoldIncomingSubordinate(state, helpers, id, incoming, outgoing) ||
        tryFoldReverseSetSubordinate(state, helpers, id, incoming, outgoing) ||
        tryFoldClassifiedSubordinate(state, helpers, id, incoming, outgoing)
      ) {
        changed = true;
      }
    }
    if (!changed) break;
  }
}
