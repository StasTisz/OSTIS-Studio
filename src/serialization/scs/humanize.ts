/*
 * Builds a lossless level-4 SCs presentation plan on top of `ResolvedScsDocument`:
 * 1. Inline anonymous single-use sc-links (`[text] (* <- lang_ru;; *)`)
 * 2. Inline anonymous constant `sc_node_tuple` sets (`{ a; b; c }`, reversing `=>` to `<=` when needed)
 * 3. Inline anonymous single-use helper `sc_node`s (`... (* ... *)`)
 * 4. Fold named single-owner subordinate structures (`name (* ... *)`) via `humanizeSubordinates.ts`
 *
 * `pinnedNodeIds` tracks every node still referenced anywhere outside its host edge so no
 * pass ever detaches or inlines a node referenced by an inline set, attribute, or alias.
 */

import { foldNamedSubordinateBlocks } from './humanizeSubordinates.ts';
import type { ResolvedPairAttr, ResolvedScsDocument } from './resolve.ts';

/** Structured inline SCs rendering target folded onto a host edge (`[...]`, `{ ... }`, or `(* ... *)`). */
export type InlineTarget =
  | {
      readonly kind: 'link';
      readonly nodeId: string;
      readonly tagNodeIds: readonly string[];
    }
  | {
      readonly kind: 'set';
      readonly members: readonly SetMember[];
    }
  | {
      readonly kind: 'helper';
      readonly nodeId: string;
      readonly named: boolean;
      readonly predicates: readonly VirtualEdge[];
    };

/** One member entry inside an inlined SCs set literal (`{ attr: target; ... }`). */
export interface SetMember {
  readonly attrs: readonly ResolvedPairAttr[];
  readonly targetId: string;
  readonly inlineTarget?: InlineTarget;
}

/** Mutable export edge representation rewritten during SCs humanization passes. */
export interface VirtualEdge {
  readonly pairId: string;
  readonly scopeId: string;
  beginId: string;
  connector: string;
  readonly attrs: readonly ResolvedPairAttr[];
  endId: string;
  inlineTarget?: InlineTarget;
}

/** Output of `humanizeResolvedScs`: rewritten virtual edges plus IDs of inlined nodes and consumed pairs. */
export interface HumanizedScsPlan {
  readonly edgesByPairId: ReadonlyMap<string, VirtualEdge>;
  readonly inlinedNodeIds: ReadonlySet<string>;
  readonly consumedPairIds: ReadonlySet<string>;
}

/** Shared mutable working state threaded across the four humanization passes. */
export interface HumanizeState {
  readonly resolved: ResolvedScsDocument;
  readonly edgesByPairId: Map<string, VirtualEdge>;
  readonly incomingByNode: Map<string, Set<VirtualEdge>>;
  readonly outgoingByNode: Map<string, Set<VirtualEdge>>;
  readonly edgeInlineDepth: Map<string, number>;
  readonly pinnedNodeIds: Set<string>;
  readonly aliasedEndTargetCounts: Map<string, number>;
  readonly inlinedNodeIds: Set<string>;
  readonly consumedPairIds: Set<string>;
}

const MAX_INLINE_DEPTH = 16;

const SET_REVERSE_CONNECTOR: Readonly<Record<string, string>> = {
  '=>': '<=',
  '_=>': '<=_',
  '<=>': '<=>',
  '_<=>': '_<=>',
};

function addEdgeToIndex(state: Pick<HumanizeState, 'incomingByNode' | 'outgoingByNode'>, edge: VirtualEdge): void {
  let outSet = state.outgoingByNode.get(edge.beginId);
  if (outSet === undefined) {
    outSet = new Set();
    state.outgoingByNode.set(edge.beginId, outSet);
  }
  outSet.add(edge);

  let inSet = state.incomingByNode.get(edge.endId);
  if (inSet === undefined) {
    inSet = new Set();
    state.incomingByNode.set(edge.endId, inSet);
  }
  inSet.add(edge);
}

function removeEdgeFromIndex(state: Pick<HumanizeState, 'incomingByNode' | 'outgoingByNode'>, edge: VirtualEdge): void {
  state.outgoingByNode.get(edge.beginId)?.delete(edge);
  state.incomingByNode.get(edge.endId)?.delete(edge);
}

function rewireEdge(
  state: HumanizeState,
  edge: VirtualEdge,
  newBeginId: string,
  newEndId: string,
  newConnector: string,
): void {
  removeEdgeFromIndex(state, edge);
  edge.beginId = newBeginId;
  edge.endId = newEndId;
  edge.connector = newConnector;
  addEdgeToIndex(state, edge);
}

function buildInitialState(resolved: ResolvedScsDocument): HumanizeState {
  const edgesByPairId = new Map<string, VirtualEdge>();
  const incomingByNode = new Map<string, Set<VirtualEdge>>();
  const outgoingByNode = new Map<string, Set<VirtualEdge>>();
  const pinnedNodeIds = new Set<string>();
  const aliasedEndTargetCounts = new Map<string, number>();

  for (const pair of resolved.pairs.values()) {
    for (const attr of pair.attrs) pinnedNodeIds.add(attr.attrNodeId);
    if (pair.alias !== undefined) {
      aliasedEndTargetCounts.set(pair.beginTargetId, (aliasedEndTargetCounts.get(pair.beginTargetId) ?? 0) + 1);
      aliasedEndTargetCounts.set(pair.endTargetId, (aliasedEndTargetCounts.get(pair.endTargetId) ?? 0) + 1);
      pinnedNodeIds.add(pair.beginTargetId);
      pinnedNodeIds.add(pair.endTargetId);
      continue;
    }
    const edge: VirtualEdge = {
      pairId: pair.element.id,
      scopeId: pair.scopeId,
      beginId: pair.beginTargetId,
      connector: pair.connector,
      attrs: pair.attrs,
      endId: pair.endTargetId,
    };
    edgesByPairId.set(pair.element.id, edge);
    addEdgeToIndex({ incomingByNode, outgoingByNode }, edge);
  }

  return {
    resolved,
    edgesByPairId,
    incomingByNode,
    outgoingByNode,
    edgeInlineDepth: new Map<string, number>(),
    pinnedNodeIds,
    aliasedEndTargetCounts,
    inlinedNodeIds: new Set<string>(),
    consumedPairIds: new Set<string>(),
  };
}

function hasAliasedIncident(state: HumanizeState, nodeId: string): boolean {
  return (state.aliasedEndTargetCounts.get(nodeId) ?? 0) > 0;
}

function activeIncidentEdges(
  state: HumanizeState,
  nodeId: string,
): { incoming: VirtualEdge[]; outgoing: VirtualEdge[] } {
  return {
    incoming: [...(state.incomingByNode.get(nodeId) ?? [])],
    outgoing: [...(state.outgoingByNode.get(nodeId) ?? [])],
  };
}

function wouldExceedInlineDepth(state: HumanizeState, consumed: readonly VirtualEdge[]): boolean {
  let maxChild = 0;
  for (const edge of consumed) {
    const d = state.edgeInlineDepth.get(edge.pairId) ?? 0;
    if (d > maxChild) maxChild = d;
  }
  return maxChild + 1 > MAX_INLINE_DEPTH;
}

function pinInlineTree(state: HumanizeState, inline: InlineTarget): void {
  if (inline.kind === 'link') {
    for (const tagId of inline.tagNodeIds) state.pinnedNodeIds.add(tagId);
    return;
  }
  if (inline.kind === 'set') {
    for (const m of inline.members) {
      for (const attr of m.attrs) state.pinnedNodeIds.add(attr.attrNodeId);
      if (m.inlineTarget !== undefined) pinInlineTree(state, m.inlineTarget);
      else state.pinnedNodeIds.add(m.targetId);
    }
    return;
  }
  for (const p of inline.predicates) {
    for (const attr of p.attrs) state.pinnedNodeIds.add(attr.attrNodeId);
    if (p.inlineTarget !== undefined) pinInlineTree(state, p.inlineTarget);
    else state.pinnedNodeIds.add(p.endId);
  }
}

function commitInlineTarget(
  state: HumanizeState,
  nodeId: string,
  host: VirtualEdge,
  consumed: readonly VirtualEdge[],
  inline: InlineTarget,
): void {
  state.inlinedNodeIds.add(nodeId);
  let maxChildDepth = 0;
  for (const edge of consumed) {
    state.consumedPairIds.add(edge.pairId);
    removeEdgeFromIndex(state, edge);
    const d = state.edgeInlineDepth.get(edge.pairId) ?? 0;
    if (d > maxChildDepth) maxChildDepth = d;
  }
  state.edgeInlineDepth.set(host.pairId, maxChildDepth + 1);
  host.inlineTarget = inline;
  pinInlineTree(state, inline);
}

function isCycleIfInlined(
  state: HumanizeState,
  helperId: string,
  initialBeginId: string,
  skipPairId?: string,
  zeroInCache?: Set<string>,
): boolean {
  const visited = new Set<string>([helperId]);
  let cur = initialBeginId;
  for (;;) {
    if (visited.has(cur)) return true;
    if (zeroInCache !== undefined && zeroInCache.has(cur)) {
      for (const v of visited) {
        if (v !== helperId) zeroInCache.add(v);
      }
      return false;
    }
    visited.add(cur);
    const inSet = state.incomingByNode.get(cur);
    let singleEdge: VirtualEdge | undefined;
    let count = 0;
    if (inSet !== undefined) {
      for (const edge of inSet) {
        if (edge.pairId === skipPairId) continue;
        singleEdge = edge;
        if (++count > 1) break;
      }
    }
    if (count === 0) {
      if (zeroInCache !== undefined) {
        for (const v of visited) {
          if (v !== helperId) zeroInCache.add(v);
        }
      }
      return false;
    }
    if (count !== 1) return false;
    cur = singleEdge!.beginId;
  }
}

/** Pass 1 — Inline anonymous single-use sc-links (`[text] (* <- lang_ru;; *)`). */
function inlineAnonymousLinks(state: HumanizeState): void {
  for (const node of state.resolved.nodes.values()) {
    if (
      state.pinnedNodeIds.has(node.element.id) ||
      !node.isLink ||
      node.hasExplicitSystemIdtf ||
      node.mainIdtfs.length > 0 ||
      (node.keynode !== 'sc_link' && node.keynode !== 'sc_node') ||
      hasAliasedIncident(state, node.element.id)
    ) {
      continue;
    }

    const { incoming, outgoing } = activeIncidentEdges(state, node.element.id);
    if (outgoing.length > 0 || incoming.length === 0) continue;
    if (incoming.some((e) => e.scopeId !== node.scopeId)) continue;

    let primary = incoming.filter((e) => e.connector !== '->' || e.attrs.length > 0);
    if (primary.length === 0 && incoming.length === 1) primary = [incoming[0]!];
    if (primary.length !== 1) continue;

    const primaryEdge = primary[0]!;
    if (primaryEdge.inlineTarget !== undefined) continue;
    const tagArcs = incoming.filter((e) => e !== primaryEdge);
    const allValidTags = tagArcs.every((t) => {
      if (t.connector !== '->' || t.attrs.length > 0) return false;
      const tagNode = state.resolved.nodes.get(t.beginId);
      return tagNode !== undefined && !tagNode.isLink && t.beginId !== node.element.id;
    });
    if (!allValidTags) continue;

    commitInlineTarget(state, node.element.id, primaryEdge, tagArcs, {
      kind: 'link',
      nodeId: node.element.id,
      tagNodeIds: tagArcs.map((t) => t.beginId),
    });
  }
}

/** Pass 2 — Inline anonymous constant `sc_node_tuple` sets (`{ a; b; c }`). */
function inlineAnonymousSets(state: HumanizeState): void {
  for (const node of state.resolved.nodes.values()) {
    if (
      state.pinnedNodeIds.has(node.element.id) ||
      node.isLink ||
      node.keynode !== 'sc_node_tuple' ||
      node.constancy !== 'const' ||
      (node.element.systemIdtf !== '' && !node.element.systemIdtf.startsWith('..set_')) ||
      node.mainIdtfs.length > 0 ||
      hasAliasedIncident(state, node.element.id)
    ) {
      continue;
    }

    const { incoming, outgoing } = activeIncidentEdges(state, node.element.id);
    if (incoming.some((e) => e.scopeId !== node.scopeId) || outgoing.some((e) => e.scopeId !== node.scopeId)) {
      continue;
    }

    const memberEdges = outgoing.filter((e) => e.connector === '->' && e.endId !== node.element.id);
    const memberPairIds = new Set(memberEdges.map((e) => e.pairId));
    const otherEdges = [...incoming, ...outgoing].filter((e) => !memberPairIds.has(e.pairId));
    if (memberEdges.length === 0 || otherEdges.length !== 1) continue;

    const host = otherEdges[0]!;
    if (host.inlineTarget !== undefined) continue;
    if (host.beginId === node.element.id && host.endId === node.element.id) continue;
    const canHost =
      host.endId === node.element.id ||
      (host.beginId === node.element.id && Object.hasOwn(SET_REVERSE_CONNECTOR, host.connector));
    if (!canHost) continue;

    const hostPartnerId = host.endId === node.element.id ? host.beginId : host.endId;
    if (memberEdges.some((m) => m.endId === node.element.id || m.endId === hostPartnerId)) continue;

    if (wouldExceedInlineDepth(state, memberEdges)) continue;

    if (host.beginId === node.element.id) {
      const reversedConn = SET_REVERSE_CONNECTOR[host.connector];
      if (reversedConn === undefined) continue;
      rewireEdge(state, host, host.endId, node.element.id, reversedConn);
    }

    commitInlineTarget(state, node.element.id, host, memberEdges, {
      kind: 'set',
      members: memberEdges.map((m) => ({
        attrs: m.attrs,
        targetId: m.endId,
        ...(m.inlineTarget !== undefined ? { inlineTarget: m.inlineTarget } : {}),
      })),
    });
  }
}

/** Pass 3 — Inline anonymous single-use helper `sc_node`s (`... (* ... *)`). */
function inlineAnonymousHelpers(state: HumanizeState): void {
  const zeroInCache = new Set<string>();
  for (const node of state.resolved.nodes.values()) {
    if (
      state.inlinedNodeIds.has(node.element.id) ||
      state.pinnedNodeIds.has(node.element.id) ||
      node.isLink ||
      node.keynode !== 'sc_node' ||
      node.constancy !== 'const' ||
      node.element.systemIdtf !== '' ||
      node.mainIdtfs.length > 0 ||
      hasAliasedIncident(state, node.element.id)
    ) {
      continue;
    }

    const { incoming, outgoing } = activeIncidentEdges(state, node.element.id);
    if (incoming.length !== 1 || outgoing.length === 0) continue;
    const host = incoming[0]!;
    if (host.inlineTarget !== undefined || host.beginId === node.element.id) continue;
    if (host.scopeId !== node.scopeId || outgoing.some((e) => e.scopeId !== node.scopeId)) continue;
    if (outgoing.some((e) => e.endId === node.element.id)) continue;
    if (wouldExceedInlineDepth(state, outgoing)) continue;
    if (isCycleIfInlined(state, node.element.id, host.beginId, undefined, zeroInCache)) continue;

    commitInlineTarget(state, node.element.id, host, outgoing, {
      kind: 'helper',
      nodeId: node.element.id,
      named: false,
      predicates: outgoing,
    });
  }
}

/** Runs the four SCs humanization passes (inline links, sets, anonymous helpers, named subordinate blocks). */
export function humanizeResolvedScs(resolved: ResolvedScsDocument): HumanizedScsPlan {
  const state = buildInitialState(resolved);
  inlineAnonymousLinks(state);
  inlineAnonymousSets(state);
  inlineAnonymousHelpers(state);
  foldNamedSubordinateBlocks(state, {
    hasAliasedIncident,
    activeIncidentEdges,
    wouldExceedInlineDepth,
    isCycleIfInlined,
    rewireEdge,
    commitInlineTarget,
  });
  return {
    edgesByPairId: state.edgesByPairId,
    inlinedNodeIds: state.inlinedNodeIds,
    consumedPairIds: state.consumedPairIds,
  };
}
