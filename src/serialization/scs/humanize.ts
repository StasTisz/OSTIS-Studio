/*
 * Builds a lossless level-4 SCs presentation plan on top of `ResolvedScsDocument`:
 * 1. Inline anonymous single-use sc-links (`[text] (* <- lang_ru;; *)`)
 * 2. Inline anonymous constant `sc_node_tuple` sets (`{ a; b; c }`, reversing `=>` to `<=` when needed)
 * 3. Inline anonymous single-use helper `sc_node`s (`... (* ... *)`)
 * 4. Fold named single-owner subordinate structures (`name (* ... *)`)
 *
 * `pinnedNodeIds` tracks every node still referenced anywhere outside its host edge so no
 * pass ever detaches or inlines a node referenced by an inline set, attribute, or alias.
 */

import type { ResolvedPairAttr, ResolvedScsDocument } from './resolve.ts';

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

export interface SetMember {
  readonly attrs: readonly ResolvedPairAttr[];
  readonly targetId: string;
  readonly inlineTarget?: InlineTarget;
}

export interface VirtualEdge {
  readonly pairId: string;
  readonly scopeId: string;
  beginId: string;
  connector: string;
  readonly attrs: readonly ResolvedPairAttr[];
  endId: string;
  inlineTarget?: InlineTarget;
}

export interface HumanizedScsPlan {
  readonly edgesByPairId: ReadonlyMap<string, VirtualEdge>;
  readonly inlinedNodeIds: ReadonlySet<string>;
  readonly consumedPairIds: ReadonlySet<string>;
}

const SET_REVERSE_CONNECTOR: Readonly<Record<string, string>> = {
  '=>': '<=',
  '_=>': '<=_',
  '<=>': '<=>',
  '_<=>': '_<=>',
};

const REVERSE_CONNECTOR: Readonly<Record<string, string>> = {
  ...SET_REVERSE_CONNECTOR,
  '->': '<-',
};

export function humanizeResolvedScs(resolved: ResolvedScsDocument): HumanizedScsPlan {
  const edgesByPairId = new Map<string, VirtualEdge>();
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
    edgesByPairId.set(pair.element.id, {
      pairId: pair.element.id,
      scopeId: pair.scopeId,
      beginId: pair.beginTargetId,
      connector: pair.connector,
      attrs: pair.attrs,
      endId: pair.endTargetId,
    });
  }

  const inlinedNodeIds = new Set<string>();
  const consumedPairIds = new Set<string>();

  const hasAliasedIncident = (nodeId: string): boolean => (aliasedEndTargetCounts.get(nodeId) ?? 0) > 0;

  const activeIncidentEdges = (nodeId: string): { incoming: VirtualEdge[]; outgoing: VirtualEdge[] } => {
    const incoming: VirtualEdge[] = [];
    const outgoing: VirtualEdge[] = [];
    for (const edge of edgesByPairId.values()) {
      if (consumedPairIds.has(edge.pairId)) continue;
      if (edge.endId === nodeId) incoming.push(edge);
      if (edge.beginId === nodeId) outgoing.push(edge);
    }
    return { incoming, outgoing };
  };

  const pinInlineTree = (inline: InlineTarget): void => {
    if (inline.kind === 'link') {
      for (const tagId of inline.tagNodeIds) pinnedNodeIds.add(tagId);
      return;
    }
    if (inline.kind === 'set') {
      for (const m of inline.members) {
        for (const attr of m.attrs) pinnedNodeIds.add(attr.attrNodeId);
        if (m.inlineTarget !== undefined) pinInlineTree(m.inlineTarget);
        else pinnedNodeIds.add(m.targetId);
      }
      return;
    }
    for (const p of inline.predicates) {
      for (const attr of p.attrs) pinnedNodeIds.add(attr.attrNodeId);
      if (p.inlineTarget !== undefined) pinInlineTree(p.inlineTarget);
      else pinnedNodeIds.add(p.endId);
    }
  };

  const isCycleIfInlined = (helperId: string, initialBeginId: string, skipPairId?: string): boolean => {
    const visited = new Set<string>([helperId]);
    let cur = initialBeginId;
    for (;;) {
      if (visited.has(cur)) return true;
      visited.add(cur);
      const incoming = activeIncidentEdges(cur).incoming.filter((e) => e.pairId !== skipPairId);
      if (incoming.length !== 1) return false;
      cur = incoming[0]!.beginId;
    }
  };

  // Pass 1 — Inline anonymous single-use sc-links (`[text] (* <- lang_ru;; *)`).
  for (const node of resolved.nodes.values()) {
    if (
      pinnedNodeIds.has(node.element.id) ||
      !node.isLink ||
      node.element.systemIdtf !== '' ||
      node.mainIdtfs.length > 0 ||
      (node.keynode !== 'sc_link' && node.keynode !== 'sc_node') ||
      hasAliasedIncident(node.element.id)
    ) {
      continue;
    }

    const { incoming, outgoing } = activeIncidentEdges(node.element.id);
    if (outgoing.length > 0 || incoming.length === 0) continue;
    if (incoming.some((e) => e.scopeId !== node.scopeId)) continue;

    let primary = incoming.filter((e) => e.connector !== '->' || e.attrs.length > 0);
    if (primary.length === 0 && incoming.length === 1) {
      primary = [incoming[0]!];
    }
    if (primary.length !== 1) continue;

    const primaryEdge = primary[0]!;
    if (primaryEdge.inlineTarget !== undefined) continue;
    const tagArcs = incoming.filter((e) => e !== primaryEdge);
    const allValidTags = tagArcs.every((t) => {
      if (t.connector !== '->' || t.attrs.length > 0) return false;
      const tagNode = resolved.nodes.get(t.beginId);
      return tagNode !== undefined && !tagNode.isLink && t.beginId !== node.element.id;
    });
    if (!allValidTags) continue;

    inlinedNodeIds.add(node.element.id);
    for (const tagArc of tagArcs) consumedPairIds.add(tagArc.pairId);
    const inline: InlineTarget = {
      kind: 'link',
      nodeId: node.element.id,
      tagNodeIds: tagArcs.map((t) => t.beginId),
    };
    primaryEdge.inlineTarget = inline;
    pinInlineTree(inline);
  }

  // Pass 2 — Inline anonymous constant sets (`{ a; b; c }`).
  for (const node of resolved.nodes.values()) {
    if (
      pinnedNodeIds.has(node.element.id) ||
      node.isLink ||
      node.keynode !== 'sc_node_tuple' ||
      node.constancy !== 'const' ||
      (node.element.systemIdtf !== '' && !node.element.systemIdtf.startsWith('..set_')) ||
      node.mainIdtfs.length > 0 ||
      hasAliasedIncident(node.element.id)
    ) {
      continue;
    }

    const { incoming, outgoing } = activeIncidentEdges(node.element.id);
    if (incoming.some((e) => e.scopeId !== node.scopeId) || outgoing.some((e) => e.scopeId !== node.scopeId)) {
      continue;
    }

    const memberEdges = outgoing.filter((e) => e.connector === '->' && e.endId !== node.element.id);
    const nonMemberSet = new Set(memberEdges.map((e) => e.pairId));
    const otherEdges: VirtualEdge[] = [];
    for (const e of [...incoming, ...outgoing]) {
      if (!nonMemberSet.has(e.pairId)) otherEdges.push(e);
    }
    if (memberEdges.length === 0 || otherEdges.length !== 1) continue;

    const host = otherEdges[0]!;
    if (host.inlineTarget !== undefined) continue;
    if (host.beginId === node.element.id && host.endId === node.element.id) continue;
    const canHost =
      host.endId === node.element.id ||
      (host.beginId === node.element.id && Object.hasOwn(SET_REVERSE_CONNECTOR, host.connector));
    if (!canHost) continue;

    const hostPartnerId = host.endId === node.element.id ? host.beginId : host.endId;
    if (memberEdges.some((m) => m.endId === node.element.id || m.endId === hostPartnerId)) {
      continue;
    }

    if (host.beginId === node.element.id) {
      const reversedConn = SET_REVERSE_CONNECTOR[host.connector];
      if (reversedConn === undefined) continue;
      host.beginId = host.endId;
      host.endId = node.element.id;
      host.connector = reversedConn;
    }

    inlinedNodeIds.add(node.element.id);
    for (const m of memberEdges) consumedPairIds.add(m.pairId);
    const inline: InlineTarget = {
      kind: 'set',
      members: memberEdges.map((m) => ({
        attrs: m.attrs,
        targetId: m.endId,
        ...(m.inlineTarget !== undefined ? { inlineTarget: m.inlineTarget } : {}),
      })),
    };
    host.inlineTarget = inline;
    pinInlineTree(inline);
  }

  // Pass 3 — Inline anonymous single-use helper `sc_node`s (`... (* ... *)`).
  for (const node of resolved.nodes.values()) {
    if (
      inlinedNodeIds.has(node.element.id) ||
      pinnedNodeIds.has(node.element.id) ||
      node.isLink ||
      node.keynode !== 'sc_node' ||
      node.constancy !== 'const' ||
      node.element.systemIdtf !== '' ||
      node.mainIdtfs.length > 0 ||
      hasAliasedIncident(node.element.id)
    ) {
      continue;
    }

    const { incoming, outgoing } = activeIncidentEdges(node.element.id);
    if (incoming.length !== 1 || outgoing.length === 0) continue;
    const host = incoming[0]!;
    if (host.inlineTarget !== undefined || host.beginId === node.element.id) continue;
    if (host.scopeId !== node.scopeId || outgoing.some((e) => e.scopeId !== node.scopeId)) continue;
    if (outgoing.some((e) => e.endId === node.element.id)) continue;
    if (isCycleIfInlined(node.element.id, host.beginId)) continue;

    inlinedNodeIds.add(node.element.id);
    for (const out of outgoing) consumedPairIds.add(out.pairId);
    const inline: InlineTarget = {
      kind: 'helper',
      nodeId: node.element.id,
      named: false,
      predicates: outgoing,
    };
    host.inlineTarget = inline;
    pinInlineTree(inline);
  }

  // Pass 4 — Fold named single-owner subordinate `(* ... *)` blocks bottom-up (up to 3 iterations).
  const isMainIdtfAttr = (edge: VirtualEdge): boolean =>
    edge.attrs.some((a) => {
      const scsId = resolved.nodes.get(a.attrNodeId)?.scsId;
      return scsId === 'nrel_main_idtf' || scsId === 'nrel_idtf';
    });

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;

    for (const node of resolved.nodes.values()) {
      const id = node.element.id;
      if (
        inlinedNodeIds.has(id) ||
        pinnedNodeIds.has(id) ||
        node.isLink ||
        node.keynode !== 'sc_node' ||
        node.constancy !== 'const' ||
        node.element.systemIdtf === '' ||
        node.mainIdtfs.length > 0 ||
        hasAliasedIncident(id)
      ) {
        continue;
      }

      const { incoming, outgoing } = activeIncidentEdges(id);
      if (
        incoming.some((e) => e.scopeId !== node.scopeId || e.beginId === id) ||
        outgoing.some((e) => e.scopeId !== node.scopeId || e.endId === id)
      ) {
        continue;
      }

      // Case A: single attributed incoming host + 1+ outgoing predicates (e.g. definitional_domain_of_*).
      if (incoming.length === 1 && outgoing.length >= 1) {
        const host = incoming[0]!;
        if (host.attrs.length > 0 && host.inlineTarget === undefined && !isCycleIfInlined(id, host.beginId)) {
          inlinedNodeIds.add(id);
          for (const out of outgoing) consumedPairIds.add(out.pairId);
          const inline: InlineTarget = { kind: 'helper', nodeId: id, named: true, predicates: outgoing };
          host.inlineTarget = inline;
          pinInlineTree(inline);
          changed = true;
          continue;
        }
      }

      // Case B: 0 incoming, 1 outgoing `=>` attributed host + 1+ `->` member predicates (e.g. subdividing_of_*).
      if (incoming.length === 0 && outgoing.length >= 2) {
        const hostCandidates = outgoing.filter(
          (e) => e.connector === '=>' && e.attrs.length > 0 && e.inlineTarget === undefined && !isMainIdtfAttr(e),
        );
        if (hostCandidates.length === 1) {
          const host = hostCandidates[0]!;
          const others = outgoing.filter((e) => e !== host);
          if (others.every((e) => e.connector === '->') && !isCycleIfInlined(id, host.endId, host.pairId)) {
            host.beginId = host.endId;
            host.endId = id;
            host.connector = REVERSE_CONNECTOR['=>']!;

            inlinedNodeIds.add(id);
            for (const out of others) consumedPairIds.add(out.pairId);
            const inline: InlineTarget = { kind: 'helper', nodeId: id, named: true, predicates: others };
            host.inlineTarget = inline;
            pinInlineTree(inline);
            changed = true;
            continue;
          }
        }
      }

      // Case C: 1 unattributed `cls -> N` incoming + 1 attributed `N -> rrel_*: owner` outgoing + 1+ `=>`/`<=` outgoing.
      if (incoming.length === 1 && outgoing.length >= 2) {
        const clsTag = incoming[0]!;
        const clsNode = resolved.nodes.get(clsTag.beginId);
        const clsValid =
          clsTag.connector === '->' &&
          clsTag.attrs.length === 0 &&
          clsTag.inlineTarget === undefined &&
          clsNode !== undefined &&
          !clsNode.isLink;
        if (!clsValid) continue;

        const hostCandidates = outgoing.filter(
          (e) => e.connector === '->' && e.attrs.length > 0 && e.inlineTarget === undefined && !isMainIdtfAttr(e),
        );
        if (hostCandidates.length === 1) {
          const host = hostCandidates[0]!;
          const others = outgoing.filter((e) => e !== host);
          if (
            others.every((e) => e.connector === '=>' || e.connector === '<=') &&
            host.endId !== clsTag.beginId &&
            !isCycleIfInlined(id, host.endId, host.pairId)
          ) {
            clsTag.beginId = id;
            clsTag.endId = clsNode.element.id;
            clsTag.connector = REVERSE_CONNECTOR['->']!;

            host.beginId = host.endId;
            host.endId = id;
            host.connector = REVERSE_CONNECTOR['->']!;

            const predicates = [clsTag, ...others];
            inlinedNodeIds.add(id);
            for (const p of predicates) consumedPairIds.add(p.pairId);
            const inline: InlineTarget = { kind: 'helper', nodeId: id, named: true, predicates };
            host.inlineTarget = inline;
            pinInlineTree(inline);
            changed = true;
          }
        }
      }
    }

    if (!changed) break;
  }

  return { edgesByPairId, inlinedNodeIds, consumedPairIds };
}
