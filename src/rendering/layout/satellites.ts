/*
 * Satellite extraction: nodes that are not primary graph items but decorations of another
 * element — edge attributes drawn beside their arc, and language tags drawn beside their link.
 */

import { NO_PARENT } from '../../core/document.ts';
import type { ScgNode } from '../../core/model.ts';
import { isMembershipArcScType } from '../../core/types.ts';
import { isVisibleLink } from '../geometry.ts';
import { addToList, proxyInScope, resolveBus } from './context.ts';
import type { LayoutContext } from './types.ts';
import type { EdgeSatellite, LinkTag, Satellites } from './types.ts';

/** Identifies edge-attribute and link-language satellite nodes in `scopeId` so they stay out of Sugiyama layering. */
export function extractSatellites(ctx: LayoutContext, scopeId: string, scopeNodes: readonly ScgNode[]): Satellites {
  const edgeSatellitesByPair = new Map<string, EdgeSatellite[]>();
  const linkTagsByLinkId = new Map<string, LinkTag[]>();
  const satelliteNodeIds = new Set<string>();

  for (const node of scopeNodes) {
    if (isVisibleLink(node) || ctx.hasBus.has(node.id)) continue;
    const incident = ctx.incidentPairs.get(node.id) ?? [];
    if (incident.length !== 1) continue;
    const onlyPair = incident[0];
    if (onlyPair === undefined) continue;

    const targetEl = ctx.doc.elements.get(resolveBus(ctx, onlyPair.endId));

    // Edge-attribute satellite: node --(onlyPair)--> pair whose both ends are visible in this scope.
    if (onlyPair.beginId === node.id && targetEl?.kind === 'pair') {
      const beginProxy = proxyInScope(ctx, targetEl.beginId, scopeId);
      const endProxy = proxyInScope(ctx, targetEl.endId, scopeId);
      if (beginProxy !== undefined && endProxy !== undefined) {
        addToList(edgeSatellitesByPair, targetEl.id, { node, attrPair: onlyPair });
        satelliteNodeIds.add(node.id);
        continue;
      }
    }

    // Link-tag satellite (e.g. lang_ru): node --(plain membership arc without attributes)--> visible sc-link in the same scope.
    if (
      (ctx.incidentPairs.get(onlyPair.id) ?? []).length === 0 &&
      resolveBus(ctx, onlyPair.beginId) === node.id &&
      isMembershipArcScType(onlyPair.scType) &&
      targetEl?.kind === 'node' &&
      isVisibleLink(targetEl) &&
      (ctx.effectiveParent.get(targetEl.id) ?? NO_PARENT) === scopeId
    ) {
      addToList(linkTagsByLinkId, targetEl.id, { node, pair: onlyPair });
      satelliteNodeIds.add(node.id);
    }
  }

  return { edgeSatellitesByPair, linkTagsByLinkId, satelliteNodeIds };
}
