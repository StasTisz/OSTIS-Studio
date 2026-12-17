/*
 * Read-only `sc-memory` explorer and graph puller for Stage 2 (`src/ostis/`).
 * Supports text search (`system_idtf` + `nrel_main_idtf` substring), `sc_node_structure` pull
 * (preserving `Const` and `Var` elements via constancy-unspecified `Unknown`/`Connector`),
 * bounded 1-hop neighborhood pull (`maxEdges`), `hydrateAddrs`, and `searchByTemplate`.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { isValidSystemIdtf } from '../core/model.ts';
import type { ScAddr } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import {
  assemblePulledProjection,
  type KbSearchHit,
  type KbSearchOptions,
  type PullOptions,
  type PullResult,
  type RawPulledElement,
  type TemplatePullResult,
} from './graphPullHelpers.ts';
import {
  getAliasAddr,
  hydratePulledIdentifiers,
  hydrateRawPulledGraph,
  loadPullServiceKeynodes,
  makeRawElement,
  makeReverseRelationTemplate,
  mapWithConcurrency,
  triplesTemplate,
  type ScGraphPullPort,
} from './graphPullHydration.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { ScServerError, type ScRpcCallOptions, type ScTemplateInput, type ScTemplateParams } from './types.ts';

export type { KbSearchHit, KbSearchOptions, PullOptions, PullResult, TemplatePullResult } from './graphPullHelpers.ts';
export type { ScGraphPullPort } from './graphPullHydration.ts';

const DEFAULT_LANGUAGES: readonly string[] = ['lang_ru', 'lang_en'];
const DEFAULT_MAX_EDGES = 100;
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_SEARCH_LIMIT = 25;
const DEFAULT_CONCURRENCY = 16;

/**
 * Read-only graph puller & KB explorer over `ScProtocolClient` + `KeynodeCache`.
 * Never mutates the knowledge base (uses `findKeynodes`, `check_elements`, `content: get/find`,
 * and `search_template` strictly with constancy-unspecified `Unknown`/`Connector`).
 */
export class GraphPuller {
  private readonly client: ScGraphPullPort;
  private readonly keynodes: KeynodeCache;
  private readonly concurrency: number;

  constructor(client: ScGraphPullPort, keynodes: KeynodeCache, options?: { readonly concurrency?: number }) {
    this.client = client;
    this.keynodes = keynodes;
    this.concurrency = Math.max(1, Math.floor(options?.concurrency ?? DEFAULT_CONCURRENCY));
  }

  /** Searches `sc-memory` read-only by `system_idtf` and `nrel_main_idtf` / `nrel_system_identifier` substrings. */
  async searchByText(rawQuery: string, options?: KbSearchOptions): Promise<KbSearchHit[]> {
    const query = rawQuery.trim();
    if (query.length === 0) return [];

    const limit = Math.max(1, Math.floor(options?.limit ?? DEFAULT_SEARCH_LIMIT));
    const languages = options?.languages ?? DEFAULT_LANGUAGES;
    const service = await loadPullServiceKeynodes(this.keynodes, languages, options);

    const exactPromise = isValidSystemIdtf(query)
      ? this.keynodes.findKeynode(query, options)
      : Promise.resolve<ScAddr | null>(null);
    const [exactAddr, linkAddrs] = await Promise.all([exactPromise, this.findLinkAddrsByQuery(query, options)]);

    const sourceByTarget = new Map<ScAddr, 'system_idtf' | 'main_idtf' | 'both'>();
    const recordHit = (addr: ScAddr, source: 'system_idtf' | 'main_idtf'): void => {
      if (addr <= 0) return;
      const prev = sourceByTarget.get(addr);
      if (prev === undefined) sourceByTarget.set(addr, source);
      else if (prev !== source) sourceByTarget.set(addr, 'both');
    };

    if (exactAddr !== null && exactAddr > 0) recordHit(exactAddr, 'system_idtf');

    const cappedLinks = linkAddrs.slice(0, limit * 2);
    if (cappedLinks.length > 0 && (service.nrelMainIdtfAddr > 0 || service.nrelSystemIdtfAddr > 0)) {
      await mapWithConcurrency(cappedLinks, this.concurrency, async (linkAddr) => {
        if (service.nrelMainIdtfAddr > 0) {
          const matches = await this.client.searchByTemplate(
            makeReverseRelationTemplate(service.nrelMainIdtfAddr, linkAddr),
            undefined,
            options,
          );
          for (const m of matches) recordHit(getAliasAddr(m, '_target', 0), 'main_idtf');
        }
        if (service.nrelSystemIdtfAddr > 0) {
          const matches = await this.client.searchByTemplate(
            makeReverseRelationTemplate(service.nrelSystemIdtfAddr, linkAddr),
            undefined,
            options,
          );
          for (const m of matches) recordHit(getAliasAddr(m, '_target', 0), 'system_idtf');
        }
      });
    }

    if (sourceByTarget.size === 0) return [];
    const candidateAddrs = [...sourceByTarget.keys()]
      .sort((a, b) => (a === exactAddr ? -1 : b === exactAddr ? 1 : a - b))
      .slice(0, limit);

    const types = await this.client.checkElements(candidateAddrs, options);
    const rawMap = new Map<ScAddr, RawPulledElement>();
    for (let i = 0; i < candidateAddrs.length; i++) {
      const addr = candidateAddrs[i]!;
      const scType = types[i]!;
      if (scType.value > 0) rawMap.set(addr, makeRawElement(addr, scType));
    }

    await hydratePulledIdentifiers(this.client, rawMap, service, this.concurrency, options);

    const hits: KbSearchHit[] = [];
    for (const addr of candidateAddrs) {
      const el = rawMap.get(addr);
      if (el === undefined) continue;
      const mainIdtfs: Record<string, string> = {};
      for (const [lang, entry] of el.mainIdtfs) mainIdtfs[lang] = entry.text;
      hits.push({
        addr,
        scType: el.scType.value,
        systemIdtf: el.systemIdtf ?? '',
        mainIdtfs,
        matchSource: sourceByTarget.get(addr)!,
      });
    }

    const rank = (hit: KbSearchHit): number =>
      hit.addr === exactAddr ? 0 : hit.matchSource === 'both' ? 1 : hit.matchSource === 'system_idtf' ? 2 : 3;
    hits.sort((a, b) => rank(a) - rank(b) || a.systemIdtf.localeCompare(b.systemIdtf) || a.addr - b.addr);
    return hits;
  }

  /** Pulls an `sc_node_structure` and optionally its nested contours, preserving `Const` and `Var` elements. */
  async pullStructure(structAddrOrIdtf: ScAddr | string, options?: PullOptions): Promise<PullResult> {
    const rootAddr = await this.resolveTargetAddr(structAddrOrIdtf, options);
    const warnings: string[] = [];
    const languages = options?.languages ?? DEFAULT_LANGUAGES;
    const includeNested = options?.includeNestedContours !== false;
    const maxDepth = Math.max(0, Math.floor(options?.maxDepth ?? DEFAULT_MAX_DEPTH));
    const includeRootAsContour = options?.includeRootAsContour === true;

    const [rootType] = await this.client.checkElements([rootAddr], options);
    if (rootType === undefined || rootType.value === 0) {
      throw new ScServerError('RPC_ERROR', `Structure addr ${rootAddr} does not exist in sc-memory`);
    }

    const service = await loadPullServiceKeynodes(this.keynodes, languages, options);
    const rawElements = new Map<ScAddr, RawPulledElement>();
    if (includeRootAsContour) rawElements.set(rootAddr, makeRawElement(rootAddr, rootType));

    const visitedStructures = new Set<ScAddr>([rootAddr]);
    const queue: Array<{ readonly structAddr: ScAddr; readonly depth: number }> = [{ structAddr: rootAddr, depth: 0 }];

    while (queue.length > 0) {
      const current = queue.shift()!;
      // `VarPermPosArc` matches `ConstPermPosArc` (`sc_template.cpp:358`); constancy-unspecified
      // `ScType.Unknown (0)` avoids `UpConstType()` skipping variable members (`_x`, `_->`).
      const matches = await this.client.searchByTemplate(
        triplesTemplate([
          [
            { type: 'addr', value: current.structAddr },
            { type: 'type', value: ScType.VarPermPosArc, alias: '_arc' },
            { type: 'type', value: ScType.Unknown, alias: '_el' },
          ],
        ]),
        undefined,
        options,
      );

      const discovered: Array<{ readonly memberAddr: ScAddr; readonly arcAddr: ScAddr }> = [];
      const newAddrsToCheck: ScAddr[] = [];
      const seenNew = new Set<ScAddr>();

      for (const m of matches) {
        const arcAddr = getAliasAddr(m, '_arc', 1);
        const memberAddr = getAliasAddr(m, '_el', 2);
        if (memberAddr <= 0) continue;
        discovered.push({ memberAddr, arcAddr });
        if (!rawElements.has(memberAddr) && !seenNew.has(memberAddr)) {
          seenNew.add(memberAddr);
          newAddrsToCheck.push(memberAddr);
        }
      }

      if (newAddrsToCheck.length > 0) {
        const types = await this.client.checkElements(newAddrsToCheck, options);
        for (let i = 0; i < newAddrsToCheck.length; i++) {
          const addr = newAddrsToCheck[i]!;
          const scType = types[i]!;
          if (scType.value > 0) rawElements.set(addr, makeRawElement(addr, scType));
        }
      }

      for (const { memberAddr, arcAddr } of discovered) {
        const el = rawElements.get(memberAddr);
        if (el === undefined) continue;
        if (current.structAddr === rootAddr) {
          el.isRootMember = true;
          if (arcAddr > 0 && el.rootMembershipArcAddr === undefined) el.rootMembershipArcAddr = arcAddr;
          if (includeRootAsContour && arcAddr > 0) el.memberOfContours.set(rootAddr, arcAddr);
        } else if (arcAddr > 0) {
          el.memberOfContours.set(current.structAddr, arcAddr);
        }

        if (
          includeNested &&
          el.scType.isStructure() &&
          current.depth < maxDepth &&
          !visitedStructures.has(memberAddr)
        ) {
          visitedStructures.add(memberAddr);
          queue.push({ structAddr: memberAddr, depth: current.depth + 1 });
        }
      }
    }

    await hydrateRawPulledGraph(this.client, rawElements, service, this.concurrency, warnings, options);

    const workspaceIdtf =
      options?.workspaceIdtf ?? (typeof structAddrOrIdtf === 'string' ? structAddrOrIdtf : undefined);
    const assembled = assemblePulledProjection(rawElements, service, {
      rootAddr,
      workspaceIdtf,
      includeRootAsContour,
      foldMainIdtf: options?.foldMainIdtf,
      existingIdByAddr: options?.existingIdByAddr,
      ledger: options?.ledger,
    });

    return {
      projection: assembled.projection,
      delta: assembled.delta,
      rootAddr,
      truncated: false,
      warnings: [...warnings, ...assembled.warnings],
    };
  }

  /** Pulls the bounded 1-hop neighborhood around `targetAddrOrIdtf` (`maxEdges` guards high-degree hubs). */
  async pullNeighborhood(targetAddrOrIdtf: ScAddr | string, options?: PullOptions): Promise<PullResult> {
    const targetAddr = await this.resolveTargetAddr(targetAddrOrIdtf, options);
    const maxEdges = Math.max(0, Math.floor(options?.maxEdges ?? DEFAULT_MAX_EDGES));
    const languages = options?.languages ?? DEFAULT_LANGUAGES;
    const warnings: string[] = [];

    const [targetType] = await this.client.checkElements([targetAddr], options);
    if (targetType === undefined || targetType.value === 0) {
      throw new ScServerError('RPC_ERROR', `Target addr ${targetAddr} does not exist in sc-memory`);
    }

    const service = await loadPullServiceKeynodes(this.keynodes, languages, options);
    const [outgoingMatches, incomingMatches] = await Promise.all([
      this.client.searchByTemplate(
        triplesTemplate([
          [
            { type: 'addr', value: targetAddr },
            { type: 'type', value: ScType.Connector, alias: '_conn' },
            { type: 'type', value: ScType.Unknown, alias: '_other' },
          ],
        ]),
        undefined,
        options,
      ),
      this.client.searchByTemplate(
        triplesTemplate([
          [
            { type: 'type', value: ScType.Unknown, alias: '_other' },
            { type: 'type', value: ScType.Connector, alias: '_conn' },
            { type: 'addr', value: targetAddr },
          ],
        ]),
        undefined,
        options,
      ),
    ]);

    const connectorAddrs = new Set<ScAddr>();
    for (const m of outgoingMatches) {
      const conn = getAliasAddr(m, '_conn', 1);
      if (conn > 0) connectorAddrs.add(conn);
    }
    for (const m of incomingMatches) {
      const conn = getAliasAddr(m, '_conn', 1);
      if (conn > 0) connectorAddrs.add(conn);
    }

    const sortedConns = [...connectorAddrs].sort((a, b) => a - b);
    const totalEdgeCount = sortedConns.length;
    const truncated = totalEdgeCount > maxEdges;
    const keptConns = truncated ? sortedConns.slice(0, maxEdges) : sortedConns;
    if (truncated) {
      warnings.push(
        `Truncated neighborhood of addr ${targetAddr}: showing ${keptConns.length} of ${totalEdgeCount} connectors`,
      );
    }

    const attrMatchesList = await mapWithConcurrency(keptConns, this.concurrency, (connAddr) =>
      this.client.searchByTemplate(
        triplesTemplate([
          [
            { type: 'type', value: ScType.Unknown, alias: '_attr' },
            { type: 'type', value: ScType.Connector, alias: '_attrArc' },
            { type: 'addr', value: connAddr },
          ],
        ]),
        undefined,
        options,
      ),
    );

    const allSeedAddrs = new Set<ScAddr>([targetAddr, ...keptConns]);
    for (const matches of attrMatchesList) {
      for (const m of matches) {
        const attrAddr = getAliasAddr(m, '_attr', 0);
        const attrArcAddr = getAliasAddr(m, '_attrArc', 1);
        if (attrAddr > 0) allSeedAddrs.add(attrAddr);
        if (attrArcAddr > 0) allSeedAddrs.add(attrArcAddr);
      }
    }

    const seedList = [...allSeedAddrs];
    const seedTypes = await this.client.checkElements(seedList, options);
    const rawElements = new Map<ScAddr, RawPulledElement>();
    for (let i = 0; i < seedList.length; i++) {
      const addr = seedList[i]!;
      const scType = seedTypes[i]!;
      if (scType.value === 0) continue;
      const raw = makeRawElement(addr, scType);
      raw.isRootMember = true;
      rawElements.set(addr, raw);
    }

    await hydrateRawPulledGraph(this.client, rawElements, service, this.concurrency, warnings, options);

    const assembled = assemblePulledProjection(rawElements, service, {
      rootAddr: targetAddr,
      foldMainIdtf: options?.foldMainIdtf,
      existingIdByAddr: options?.existingIdByAddr,
      ledger: options?.ledger,
    });

    return {
      projection: assembled.projection,
      delta: assembled.delta,
      rootAddr: targetAddr,
      truncated,
      totalEdgeCount,
      warnings: [...warnings, ...assembled.warnings],
    };
  }

  /** Hydrates an arbitrary set of `ScAddr`s into a `PullResult` (shared with Phase 2.3 `eventBridge`). */
  async hydrateAddrs(addrs: readonly ScAddr[], options?: PullOptions): Promise<PullResult> {
    const unique = [...new Set(addrs.filter((a) => Number.isInteger(a) && a > 0))];
    if (unique.length === 0) {
      return {
        projection: { elements: new Map(), canonicalIdByElementId: new Map(), busOwnerByBusId: new Map() },
        delta: { created: [], updated: [], deletedIds: [] },
        rootAddr: 0,
        truncated: false,
        warnings: [],
      };
    }

    const languages = options?.languages ?? DEFAULT_LANGUAGES;
    const warnings: string[] = [];
    const [service, types] = await Promise.all([
      loadPullServiceKeynodes(this.keynodes, languages, options),
      this.client.checkElements(unique, options),
    ]);

    const rawElements = new Map<ScAddr, RawPulledElement>();
    for (let i = 0; i < unique.length; i++) {
      const addr = unique[i]!;
      const scType = types[i]!;
      if (scType.value === 0) continue;
      const raw = makeRawElement(addr, scType);
      raw.isRootMember = true;
      rawElements.set(addr, raw);
    }

    await hydrateRawPulledGraph(this.client, rawElements, service, this.concurrency, warnings, options);

    const assembled = assemblePulledProjection(rawElements, service, {
      rootAddr: unique[0] ?? 0,
      foldMainIdtf: options?.foldMainIdtf,
      existingIdByAddr: options?.existingIdByAddr,
      ledger: options?.ledger,
    });

    return {
      projection: assembled.projection,
      delta: assembled.delta,
      rootAddr: unique[0] ?? 0,
      truncated: false,
      warnings: [...warnings, ...assembled.warnings],
    };
  }

  /** Runs `search_template` and hydrates the matched `ScAddr` subgraph into a `TemplatePullResult`. */
  async searchByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: PullOptions,
  ): Promise<TemplatePullResult> {
    const warnings: string[] = [];
    if (
      params !== undefined &&
      Object.keys(params).length > 0 &&
      (template.kind === 'scs' || template.kind === 'triples')
    ) {
      warnings.push(
        `sc-server ignores template params for "${template.kind}" search_template queries (params only apply to addr/idtf templates)`,
      );
    }

    const matches = await this.client.searchByTemplate(template, params, options);
    const maxEdges = Math.max(0, Math.floor(options?.maxEdges ?? DEFAULT_MAX_EDGES));
    const maxAddrs = Math.max(10, maxEdges * 3);

    const collected = new Set<ScAddr>();
    let truncated = false;
    for (const match of matches) {
      for (const addr of match.addrs) {
        if (addr <= 0) continue;
        if (collected.size >= maxAddrs && !collected.has(addr)) {
          truncated = true;
          break;
        }
        collected.add(addr);
      }
      if (truncated) break;
    }

    if (truncated) {
      warnings.push(`Truncated template search hydration to ${collected.size} elements from ${matches.length} matches`);
    }

    const hydrated = await this.hydrateAddrs([...collected], options);
    return {
      ...hydrated,
      truncated: hydrated.truncated || truncated,
      warnings: [...warnings, ...hydrated.warnings],
      matches,
    };
  }

  private async resolveTargetAddr(target: ScAddr | string, options?: ScRpcCallOptions): Promise<ScAddr> {
    if (typeof target === 'number') {
      if (!Number.isInteger(target) || target <= 0) {
        throw new ScServerError('VALIDATION_ERROR', `Target ScAddr must be a positive integer, got ${String(target)}`);
      }
      return target;
    }
    const trimmed = target.trim();
    if (trimmed.length === 0) {
      throw new ScServerError('VALIDATION_ERROR', 'Target system identifier must be non-empty');
    }
    const found = await this.keynodes.findKeynode(trimmed, options);
    if (found === null || found <= 0) {
      throw new ScServerError('RPC_ERROR', `Element with system identifier "${trimmed}" was not found in sc-memory`);
    }
    return found;
  }

  private async findLinkAddrsByQuery(query: string, options?: ScRpcCallOptions): Promise<ScAddr[]> {
    try {
      const rows = await this.client.searchLinksByContentSubstrings([query], options);
      return rows[0] ?? [];
    } catch (err) {
      if (err instanceof ScServerError && err.code === 'RPC_ERROR') {
        const rows = await this.client.searchLinksByContents([query], options);
        return rows[0] ?? [];
      }
      throw err;
    }
  }
}
