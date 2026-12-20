/*
 * Read-only KB text search (`system_idtf` + `nrel_main_idtf` / `nrel_system_identifier` substrings)
 * extracted from `graphPuller.ts` to keep every module cleanly <= 500 LOC.
 * Note on `ostis/sc-machine:0.10.2`: `find_links_by_substr` is case-sensitive and uses a
 * token-prefix index (`term_separators = " _"` in `sc-machine.ini`); batching deduplicated case
 * variants (`[query, capitalize(query), lower, upper]`) resolves case mismatches in 1 RPC.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import type { ScAddr } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import type { KbSearchHit, KbSearchOptions, PullOptions, RawPulledElement } from './graphPullHelpers.ts';
import {
  clampFiniteInt,
  getAliasAddr,
  hydratePulledIdentifiers,
  isSafeRecordKey,
  loadPullServiceKeynodes,
  makeRawElement,
  makeReverseAnyRelationTemplate,
  mapWithConcurrency,
  triplesTemplate,
  type ScGraphPullPort,
} from './graphPullHydration.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { ScServerError, type ScRpcCallOptions } from './types.ts';
import { isValidWireSystemIdtf } from './wireValidation.ts';

const DEFAULT_SEARCH_LIMIT = 25;

function buildCaseQueryVariants(query: string): string[] {
  const lower = query.toLowerCase();
  const upper = query.toUpperCase();
  const capitalized = lower.length > 0 ? lower[0]!.toUpperCase() + lower.slice(1) : lower;
  const variants: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [query, capitalized, lower, upper]) {
    if (candidate.length > 0 && !seen.has(candidate)) {
      seen.add(candidate);
      variants.push(candidate);
    }
  }
  return variants;
}

function mergeUniqueAddrRows(rows: readonly (readonly ScAddr[])[]): ScAddr[] {
  const out: ScAddr[] = [];
  const seen = new Set<ScAddr>();
  for (const row of rows) {
    for (const addr of row) {
      if (addr > 0 && !seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
    }
  }
  return out;
}

/**
 * Finds link `ScAddr`s matching `query` via batched case-variant substring search,
 * degrading gracefully to exact-content match when `search_by_substring` is disabled.
 */
export async function findLinkAddrsByTextQuery(
  client: ScGraphPullPort,
  query: string,
  options?: ScRpcCallOptions,
): Promise<ScAddr[]> {
  const variants = buildCaseQueryVariants(query);
  try {
    const rows = await client.searchLinksByContentSubstrings(variants, options);
    return mergeUniqueAddrRows(rows);
  } catch (err) {
    if (err instanceof ScServerError && err.code === 'RPC_ERROR') {
      const rows = await client.searchLinksByContents(variants, options);
      return mergeUniqueAddrRows(rows);
    }
    throw err;
  }
}

function rankMatchSource(
  addr: ScAddr,
  exactAddr: ScAddr | null,
  matchSource: 'system_idtf' | 'main_idtf' | 'both',
): number {
  if (addr === exactAddr) return 0;
  if (matchSource === 'both') return 1;
  if (matchSource === 'system_idtf') return 2;
  return 3;
}

/** Searches `sc-memory` read-only by `system_idtf` and `nrel_main_idtf` / `nrel_system_identifier` substrings. */
export async function searchKbByText(
  client: ScGraphPullPort,
  keynodes: KeynodeCache,
  rawQuery: string,
  defaultLanguages: readonly string[],
  concurrency: number,
  options?: KbSearchOptions,
): Promise<KbSearchHit[]> {
  const query = rawQuery.trim();
  if (query.length === 0) return [];

  const limit = clampFiniteInt(options?.limit, DEFAULT_SEARCH_LIMIT, 1);
  const languages = options?.languages ?? defaultLanguages;
  const service = await loadPullServiceKeynodes(keynodes, languages, options);

  const exactPromise = isValidWireSystemIdtf(query)
    ? keynodes.findKeynode(query, options)
    : Promise.resolve<ScAddr | null>(null);
  const [exactAddr, linkAddrs] = await Promise.all([exactPromise, findLinkAddrsByTextQuery(client, query, options)]);

  const sourceByTarget = new Map<ScAddr, 'system_idtf' | 'main_idtf' | 'both'>();
  const recordHit = (addr: ScAddr, source: 'system_idtf' | 'main_idtf'): void => {
    if (addr <= 0) return;
    const prev = sourceByTarget.get(addr);
    if (prev === undefined) sourceByTarget.set(addr, source);
    else if (prev !== source) sourceByTarget.set(addr, 'both');
  };

  if (exactAddr !== null && exactAddr > 0) recordHit(exactAddr, 'system_idtf');

  // Scan matched links in bounded chunks so plain non-identifier links do not crowd out real concepts (M2).
  if (linkAddrs.length > 0 && (service.nrelMainIdtfAddr > 0 || service.nrelSystemIdtfAddr > 0)) {
    const maxLinksToScan = Math.min(linkAddrs.length, Math.max(limit * 8, 200));
    const chunkSize = Math.max(concurrency, limit * 2);
    const targetCandidatePool = Math.max(limit * 4, 32);

    for (let offset = 0; offset < maxLinksToScan; offset += chunkSize) {
      const chunk = linkAddrs.slice(offset, Math.min(offset + chunkSize, maxLinksToScan));
      await mapWithConcurrency(chunk, concurrency, async (linkAddr) => {
        const matches = await client.searchByTemplate(makeReverseAnyRelationTemplate(linkAddr), undefined, options);
        for (const m of matches) {
          const relAddr = getAliasAddr(m, '_rel', 3);
          const targetAddr = getAliasAddr(m, '_target', 0);
          if (service.nrelMainIdtfAddr > 0 && relAddr === service.nrelMainIdtfAddr) {
            recordHit(targetAddr, 'main_idtf');
          } else if (service.nrelSystemIdtfAddr > 0 && relAddr === service.nrelSystemIdtfAddr) {
            recordHit(targetAddr, 'system_idtf');
          }
        }
      });
      if (sourceByTarget.size >= targetCandidatePool) break;
    }
  }

  if (sourceByTarget.size === 0) return [];
  // Rank by `matchSource` BEFORE slicing to `limit` so high-ScAddr `'both'`/`'system_idtf'` hits are never truncated (M2).
  const candidateAddrs = [...sourceByTarget.keys()]
    .sort((a, b) => {
      const rankDiff =
        rankMatchSource(a, exactAddr, sourceByTarget.get(a)!) - rankMatchSource(b, exactAddr, sourceByTarget.get(b)!);
      return rankDiff !== 0 ? rankDiff : a - b;
    })
    .slice(0, limit);

  const types = await client.checkElements(candidateAddrs, options);
  const rawMap = new Map<ScAddr, RawPulledElement>();
  for (let i = 0; i < candidateAddrs.length; i++) {
    const addr = candidateAddrs[i]!;
    const scType = types[i]!;
    if (scType.value > 0) rawMap.set(addr, makeRawElement(addr, scType));
  }

  await hydratePulledIdentifiers(client, rawMap, service, concurrency, options);

  const hits: KbSearchHit[] = [];
  for (const addr of candidateAddrs) {
    const el = rawMap.get(addr);
    if (el === undefined) continue;
    const mainIdtfs: Record<string, string> = {};
    for (const [lang, entry] of el.mainIdtfs) {
      if (isSafeRecordKey(lang)) mainIdtfs[lang] = entry.text;
    }
    hits.push({
      addr,
      scType: el.scType.value,
      systemIdtf: el.systemIdtf ?? '',
      mainIdtfs,
      matchSource: sourceByTarget.get(addr)!,
    });
  }

  hits.sort(
    (a, b) =>
      rankMatchSource(a.addr, exactAddr, a.matchSource) - rankMatchSource(b.addr, exactAddr, b.matchSource) ||
      a.systemIdtf.localeCompare(b.systemIdtf) ||
      a.addr - b.addr,
  );
  return hits;
}

/**
 * Shared BFS expansion of `ConstNodeStructure` contours into `rawElements` (used by both
 * `GraphPuller.pullStructure` and `GraphPuller.hydrateAddrs` with `expandStructures: true`).
 * Returns `true` when expansion hit `maxElements` truncation.
 */
export async function expandStructuresBfs(
  client: ScGraphPullPort,
  rawElements: Map<ScAddr, RawPulledElement>,
  queue: Array<{ readonly structAddr: ScAddr; readonly depth: number }>,
  visitedStructures: Set<ScAddr>,
  cfg: {
    readonly rootAddr: ScAddr;
    readonly includeRootAsContour: boolean;
    readonly includeNested: boolean;
    readonly maxDepth: number;
    readonly maxElements: number;
    readonly options?: PullOptions;
  },
): Promise<boolean> {
  const excludeAddrs = cfg.options?.excludeAddrs;
  let truncated = false;
  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    // `VarPermPosArc` matches `ConstPermPosArc`; `ScType.Unknown (0)` avoids `UpConstType()` skipping variables.
    const matches = await client.searchByTemplate(
      triplesTemplate([
        [
          { type: 'addr', value: current.structAddr },
          { type: 'type', value: ScType.VarPermPosArc, alias: '_arc' },
          { type: 'type', value: ScType.Unknown, alias: '_el' },
        ],
      ]),
      undefined,
      cfg.options,
    );

    const discovered: Array<{ readonly memberAddr: ScAddr; readonly arcAddr: ScAddr }> = [];
    const newAddrs: ScAddr[] = [];
    const seenNew = new Set<ScAddr>();
    for (const m of matches) {
      const arcAddr = getAliasAddr(m, '_arc', 1);
      const memberAddr = getAliasAddr(m, '_el', 2);
      if (memberAddr <= 0 || excludeAddrs?.has(memberAddr)) continue;
      discovered.push({ memberAddr, arcAddr });
      if (!rawElements.has(memberAddr) && !seenNew.has(memberAddr)) {
        seenNew.add(memberAddr);
        newAddrs.push(memberAddr);
      }
    }

    const remaining = Math.max(0, cfg.maxElements - rawElements.size);
    let addrsToCheck = newAddrs;
    if (newAddrs.length > remaining) {
      truncated = true;
      addrsToCheck = [...newAddrs].sort((a, b) => a - b).slice(0, remaining);
    }
    if (addrsToCheck.length > 0) {
      const types = await client.checkElements(addrsToCheck, cfg.options);
      for (let i = 0; i < addrsToCheck.length; i++) {
        if (types[i]!.value > 0) rawElements.set(addrsToCheck[i]!, makeRawElement(addrsToCheck[i]!, types[i]!));
      }
    }

    for (const { memberAddr, arcAddr } of discovered) {
      const el = rawElements.get(memberAddr);
      if (el === undefined) continue;
      if (cfg.rootAddr > 0 && current.structAddr === cfg.rootAddr) {
        el.isRootMember = true;
        if (arcAddr > 0 && el.rootMembershipArcAddr === undefined) el.rootMembershipArcAddr = arcAddr;
        if (cfg.includeRootAsContour && arcAddr > 0) el.memberOfContours.set(cfg.rootAddr, arcAddr);
      } else if (arcAddr > 0) {
        el.memberOfContours.set(current.structAddr, arcAddr);
      }
      if (
        !truncated &&
        rawElements.size < cfg.maxElements &&
        cfg.includeNested &&
        el.scType.isStructure() &&
        el.scType.isConst() &&
        current.depth < cfg.maxDepth &&
        !visitedStructures.has(memberAddr)
      ) {
        visitedStructures.add(memberAddr);
        queue.push({ structAddr: memberAddr, depth: current.depth + 1 });
      }
    }
  }
  return truncated;
}
