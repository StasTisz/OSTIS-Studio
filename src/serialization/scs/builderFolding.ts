/*
 * Semantic import optimizations for `IrDocumentBuilder`:
 * 1. `analyzeFoldableMainIdtfs` folds clean single-tagged `X => nrel_main_idtf: [Text] (* <- lang_*;; *);;`
 *    sentences directly into `element.mainIdtfs[lang]`, removing 4-5 helper elements per label.
 * 2. `attachHubBuses` creates vertical `ScgBus` trunks for high fan-out hubs and structured definition
 *    hubs so radial branches comb cleanly off a vertical bus.
 */

import { NO_PARENT, createBus } from '../../core/document.ts';
import type { ScgDocument, ScgNode, ScgPair } from '../../core/model.ts';
import { ScType } from '../../core/types.ts';
import { isClassifierNode } from './builderAliasing.ts';
import type { IrTriple, ScsIr } from './ir.ts';
import { buildLinkLocalKey, buildScopedKey } from './layoutSchema.ts';
import { isScsIdtfConst, isValidScsSystemIdtf } from './mapping.ts';

/** Single folded `nrel_main_idtf` entry extracted from an SCs sentence into `element.mainIdtfs`. */
export interface FoldedMainIdtf {
  readonly lang: string;
  readonly text: string;
}

/** Plan of `nrel_main_idtf` triples, language-tag triples, and service nodes eligible for folding. */
export interface MainIdtfFoldPlan {
  readonly foldedMainTriples: ReadonlyMap<string, FoldedMainIdtf>;
  readonly foldedTagTripleIds: ReadonlySet<string>;
  readonly foldedServiceNames: ReadonlySet<string>;
}

/** Empty fold plan used when `foldMainIdtf` is disabled. */
export const EMPTY_MAIN_IDTF_FOLD_PLAN: MainIdtfFoldPlan = {
  foldedMainTriples: new Map(),
  foldedTagTripleIds: new Set(),
  foldedServiceNames: new Set(),
};

/** Default outgoing edge threshold above which `attachHubBuses` creates an SCg bus trunk. */
export const DEFAULT_HUB_BUS_THRESHOLD = 6;

function resolveFoldTargetKey(ir: ScsIr, triple: IrTriple): string | undefined {
  if (triple.src.kind === 'symbol') {
    if (ir.namedLinks.has(triple.src.name)) return undefined;
    const contourIrId =
      ir.namedContoursByScope.get(`${triple.scopeIrId}\0${triple.src.name}`) ??
      ir.namedContoursAny.get(triple.src.name);
    if (contourIrId !== undefined) {
      return ir.contours.get(contourIrId)?.parentScopeIrId === triple.scopeIrId ? `contour:${contourIrId}` : undefined;
    }
    return `symbol:${triple.src.name}`;
  }
  if (triple.src.kind === 'contour') {
    return ir.contours.get(triple.src.irId)?.parentScopeIrId === triple.scopeIrId
      ? `contour:${triple.src.irId}`
      : undefined;
  }
  return undefined;
}

function irScopeKey(ir: ScsIr, scopeIrId: string): string {
  const parts: string[] = [];
  let cur = scopeIrId;
  const seen = new Set<string>();
  while (cur !== NO_PARENT && !seen.has(cur)) {
    seen.add(cur);
    const c = ir.contours.get(cur);
    if (c === undefined) break;
    parts.push(c.name ?? `..contour_${cur}`);
    cur = c.parentScopeIrId;
  }
  return parts.reverse().join('/');
}

function buildPreservedBudget(
  ir: ScsIr,
  preservedLinkCounts: ReadonlyMap<string, number> | undefined,
  foldCandidateLinkKeys: ReadonlySet<string>,
  layoutNodeKeys?: ReadonlySet<string>,
): Map<string, number> {
  if (preservedLinkCounts === undefined || preservedLinkCounts.size === 0) return new Map();
  const remaining = new Map(preservedLinkCounts);
  const countedNonCandidateLinks = new Set<string>();
  const consume = (scopeIrId: string, linkKey: string, data: string): void => {
    if (foldCandidateLinkKeys.has(linkKey) || countedNonCandidateLinks.has(linkKey)) return;
    countedNonCandidateLinks.add(linkKey);
    const baseKey = buildScopedKey(irScopeKey(ir, scopeIrId), buildLinkLocalKey(false, true, data));
    const cur = remaining.get(baseKey) ?? 0;
    if (cur > 0) remaining.set(baseKey, cur - 1);
  };

  for (const t of ir.triples) {
    if (t.src.kind === 'link' && !t.src.url && !t.src.isVar) consume(t.scopeIrId, t.src.key, t.src.data);
    if (t.dst.kind === 'link' && !t.dst.url && !t.dst.isVar) consume(t.scopeIrId, t.dst.key, t.dst.data);
  }
  for (const decl of ir.declaredInlineLinks) {
    if (!decl.ref.url && !decl.ref.isVar) consume(decl.scopeIrId, decl.ref.key, decl.ref.data);
  }
  for (const [scopeKey, link] of ir.namedLinksByScope) {
    if (link.url || link.isVar) continue;
    const sepIdx = scopeKey.indexOf('\0');
    const name = sepIdx >= 0 ? scopeKey.slice(sepIdx + 1) : scopeKey;
    const explicitKey = buildScopedKey(irScopeKey(ir, link.scopeIrId), name);
    if (layoutNodeKeys !== undefined && layoutNodeKeys.has(explicitKey)) continue;
    consume(link.scopeIrId, `named:${scopeKey}`, link.data);
  }
  return remaining;
}

/**
 * Finds `X => nrel_main_idtf: [Text] (* <- lang_*;; *);;` triples safe to store inside
 * `element.mainIdtfs`. Any triple whose link, tag arc, or main arc is referenced elsewhere,
 * lacks an explicit `lang_*` tag, has a `sc_link_class` type, or collides on `(target, lang)`
 * is preserved verbatim as SCg elements.
 */
export function analyzeFoldableMainIdtfs(
  ir: ScsIr,
  preservedLinkCounts?: ReadonlyMap<string, number>,
  layoutNodeKeys?: ReadonlySet<string>,
): MainIdtfFoldPlan {
  const referencedPairIrIds = new Set<string>();
  const triplesTouchingLink = new Map<string, IrTriple[]>();

  const recordLinkTouch = (linkKey: string, triple: IrTriple): void => {
    let list = triplesTouchingLink.get(linkKey);
    if (list === undefined) {
      list = [];
      triplesTouchingLink.set(linkKey, list);
    }
    list.push(triple);
  };

  for (const t of ir.triples) {
    if (t.src.kind === 'pair') referencedPairIrIds.add(t.src.irId);
    if (t.dst.kind === 'pair') referencedPairIrIds.add(t.dst.irId);
    if (t.src.kind === 'link') recordLinkTouch(t.src.key, t);
    if (t.dst.kind === 'link') recordLinkTouch(t.dst.key, t);
  }

  const candidates: {
    readonly triple: IrTriple;
    readonly tagTripleId: string;
    readonly lang: string;
    readonly text: string;
    readonly baseKey: string;
    readonly claimKey: string;
  }[] = [];
  const foldCandidateLinkKeys = new Set<string>();
  const seenCandidateClaims = new Set<string>();

  for (const t of ir.triples) {
    if (t.scType !== ScType.ConstCommonArc.value) continue;
    if (t.attrs.length !== 1 || t.attrs[0]!.name !== 'nrel_main_idtf' || t.attrs[0]!.isVar) continue;
    if (referencedPairIrIds.has(t.irId)) continue;
    if (
      t.dst.kind !== 'link' ||
      t.dst.isVar ||
      t.dst.url ||
      t.dst.data.length === 0 ||
      ir.linkDeclaredScType.has(t.dst.key)
    ) {
      continue;
    }

    const targetKey = resolveFoldTargetKey(ir, t);
    if (targetKey === undefined) continue;

    const others = (triplesTouchingLink.get(t.dst.key) ?? []).filter((u) => u.irId !== t.irId);
    if (others.length !== 1) continue;
    const tagTriple = others[0]!;
    if (
      referencedPairIrIds.has(tagTriple.irId) ||
      tagTriple.scopeIrId !== t.scopeIrId ||
      tagTriple.scType !== ScType.ConstPermPosArc.value ||
      tagTriple.attrs.length !== 0 ||
      tagTriple.dst.kind !== 'link' ||
      tagTriple.dst.key !== t.dst.key ||
      tagTriple.src.kind !== 'symbol' ||
      !tagTriple.src.name.startsWith('lang_') ||
      !isValidScsSystemIdtf(tagTriple.src.name) ||
      !isScsIdtfConst(tagTriple.src.name)
    ) {
      continue;
    }

    const lang = tagTriple.src.name;
    const claimKey = `${t.scopeIrId}\0${targetKey}\0${lang}`;
    if (seenCandidateClaims.has(claimKey)) continue;
    seenCandidateClaims.add(claimKey);
    const baseKey = buildScopedKey(irScopeKey(ir, t.scopeIrId), buildLinkLocalKey(false, true, t.dst.data));
    candidates.push({ triple: t, tagTripleId: tagTriple.irId, lang, text: t.dst.data, baseKey, claimKey });
    foldCandidateLinkKeys.add(t.dst.key);
  }

  const remainingPreserved = buildPreservedBudget(ir, preservedLinkCounts, foldCandidateLinkKeys, layoutNodeKeys);
  const foldedMainTriples = new Map<string, FoldedMainIdtf>();
  const foldedTagTripleIds = new Set<string>();
  const foldedServiceNames = new Set<string>();
  const claimedLangByTarget = new Map<string, string>();

  for (const c of candidates) {
    const budget = remainingPreserved.get(c.baseKey) ?? 0;
    if (budget > 0) {
      remainingPreserved.set(c.baseKey, budget - 1);
      continue;
    }
    const existingText = claimedLangByTarget.get(c.claimKey);
    if (existingText !== undefined && existingText !== c.text) continue;
    claimedLangByTarget.set(c.claimKey, c.text);
    foldedMainTriples.set(c.triple.irId, { lang: c.lang, text: c.text });
    foldedTagTripleIds.add(c.tagTripleId);
    foldedServiceNames.add('nrel_main_idtf');
    foldedServiceNames.add(c.lang);
  }

  return { foldedMainTriples, foldedTagTripleIds, foldedServiceNames };
}

/**
 * Attaches an `ScgBus` to non-link hubs with >= `threshold` outgoing same-scope pairs, or to
 * named classifier definition hubs (`>= 4` attributed outgoing + `>= 5` total incident pairs).
 */
export function attachHubBuses(doc: ScgDocument, threshold: number): number {
  if (threshold <= 0) return 0;

  const existingBusOwners = new Set<string>();
  const outgoingByNode = new Map<string, ScgPair[]>();
  const incomingCountByNode = new Map<string, number>();
  const attributedPairIds = new Set<string>();
  const nodes: ScgNode[] = [];

  for (const el of doc.elements.values()) {
    if (el.kind === 'bus') existingBusOwners.add(el.ownerId);
    else if (el.kind === 'node') nodes.push(el);
    else if (el.kind === 'pair' && doc.elements.get(el.endId)?.kind === 'pair') {
      attributedPairIds.add(el.endId);
    }
  }

  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair') continue;
    if (el.endId === el.beginId) continue;
    const beginEl = doc.elements.get(el.beginId);
    const endEl = doc.elements.get(el.endId);
    if (beginEl?.kind !== 'node' || endEl?.kind !== 'node') continue;
    if (beginEl.parentId !== el.parentId || endEl.parentId !== el.parentId) continue;
    let list = outgoingByNode.get(beginEl.id);
    if (list === undefined) {
      list = [];
      outgoingByNode.set(beginEl.id, list);
    }
    list.push(el);
    incomingCountByNode.set(endEl.id, (incomingCountByNode.get(endEl.id) ?? 0) + 1);
  }

  let created = 0;
  for (const node of nodes) {
    if (node.content.kind !== 'empty' || node.visualAliasOfId !== undefined) continue;
    if (existingBusOwners.has(node.id)) continue;
    const outgoing = outgoingByNode.get(node.id);
    if (outgoing === undefined) continue;

    const incoming = incomingCountByNode.get(node.id) ?? 0;
    const attributedOut = outgoing.filter((p) => attributedPairIds.has(p.id)).length;
    const isDefinitionHub =
      threshold <= DEFAULT_HUB_BUS_THRESHOLD &&
      isClassifierNode(node) &&
      outgoing.length >= 4 &&
      outgoing.length + incoming >= 5 &&
      attributedOut >= 4;
    if (outgoing.length < threshold && !isDefinitionHub) continue;

    const busLength = Math.max(120, outgoing.length * 28);
    const bus = createBus(doc, {
      ownerId: node.id,
      parentId: node.parentId,
      points: [
        { x: node.pos.x, y: node.pos.y },
        { x: node.pos.x, y: node.pos.y + busLength },
      ],
    });
    for (let i = 0; i < outgoing.length; i++) {
      const pair = outgoing[i]!;
      pair.beginId = bus.id;
      pair.beginDot = (i + 1) / (outgoing.length + 1);
    }
    created++;
  }

  return created;
}
