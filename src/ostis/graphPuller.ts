/*
 * Read-only `sc-memory` explorer and graph puller for Stage 2 (`src/ostis/`).
 * Supports text search (`system_idtf` + `nrel_main_idtf` substring), `sc_node_structure` pull
 * (preserving `Const` and `Var` elements via constancy-unspecified `Unknown`/`Connector`),
 * bounded 1-hop neighborhood pull (`maxEdges`), `hydrateAddrs`, and `searchByTemplate`.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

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
  clampFiniteInt,
  getAliasAddr,
  hydrateRawPulledGraph,
  loadPullServiceKeynodes,
  makeForwardAnyRelationTemplate,
  makeRawElement,
  mapWithConcurrency,
  resolvePullTargetAddr,
  triplesTemplate,
  type ScGraphPullPort,
} from './graphPullHydration.ts';
import { searchKbByText } from './graphSearch.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import { ScServerError, type ScTemplateInput, type ScTemplateParams } from './types.ts';

export type { KbSearchHit, KbSearchOptions, PullOptions, PullResult, TemplatePullResult } from './graphPullHelpers.ts';
export type { ScGraphPullPort } from './graphPullHydration.ts';

const DEFAULT_LANGUAGES: readonly string[] = ['lang_ru', 'lang_en'];
const DEFAULT_MAX_ELEMENTS = 1000;
const DEFAULT_MAX_EDGES = 100;
const DEFAULT_MAX_DEPTH = 3;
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
    this.concurrency = clampFiniteInt(options?.concurrency, DEFAULT_CONCURRENCY, 1);
  }

  /** Searches `sc-memory` read-only by `system_idtf` and `nrel_main_idtf` / `nrel_system_identifier` substrings. */
  async searchByText(rawQuery: string, options?: KbSearchOptions): Promise<KbSearchHit[]> {
    return searchKbByText(this.client, this.keynodes, rawQuery, DEFAULT_LANGUAGES, this.concurrency, options);
  }

  /** Pulls an `sc_node_structure` and optionally its nested contours, preserving `Const` and `Var` elements. */
  async pullStructure(structAddrOrIdtf: ScAddr | string, options?: PullOptions): Promise<PullResult> {
    const rootAddr = await resolvePullTargetAddr(this.keynodes, structAddrOrIdtf, options);
    const warnings: string[] = [];
    const languages = options?.languages ?? DEFAULT_LANGUAGES;
    const includeNested = options?.includeNestedContours !== false;
    const maxDepth = clampFiniteInt(options?.maxDepth, DEFAULT_MAX_DEPTH, 0);
    const maxElements = clampFiniteInt(options?.maxElements, DEFAULT_MAX_ELEMENTS, 0);
    const includeRootAsContour = options?.includeRootAsContour === true;

    const [rootType] = await this.client.checkElements([rootAddr], options);
    if (rootType === undefined || rootType.value === 0) {
      throw new ScServerError('RPC_ERROR', `Structure addr ${rootAddr} does not exist in sc-memory`);
    }

    const service = await loadPullServiceKeynodes(this.keynodes, languages, options);
    const rawElements = new Map<ScAddr, RawPulledElement>();
    let truncated = false;
    if (includeRootAsContour) {
      if (maxElements === 0) {
        truncated = true;
      } else {
        rawElements.set(rootAddr, makeRawElement(rootAddr, rootType));
      }
    }

    const visitedStructures = new Set<ScAddr>([rootAddr]);
    const queue: Array<{ readonly structAddr: ScAddr; readonly depth: number }> = truncated
      ? []
      : [{ structAddr: rootAddr, depth: 0 }];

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

      const remaining = Math.max(0, maxElements - rawElements.size);
      let addrsToCheck = newAddrsToCheck;
      if (newAddrsToCheck.length > remaining) {
        truncated = true;
        addrsToCheck = [...newAddrsToCheck].sort((a, b) => a - b).slice(0, remaining);
      }

      if (addrsToCheck.length > 0) {
        const types = await this.client.checkElements(addrsToCheck, options);
        for (let i = 0; i < addrsToCheck.length; i++) {
          const addr = addrsToCheck[i]!;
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
          !truncated &&
          rawElements.size < maxElements &&
          includeNested &&
          el.scType.isStructure() &&
          el.scType.isConst() &&
          current.depth < maxDepth &&
          !visitedStructures.has(memberAddr)
        ) {
          visitedStructures.add(memberAddr);
          queue.push({ structAddr: memberAddr, depth: current.depth + 1 });
        }
      }

      if (truncated) break;
    }

    if (truncated) {
      warnings.push(
        `Truncated structure addr ${rootAddr}: stopped at maxElements=${maxElements} (${rawElements.size} elements loaded)`,
      );
    }

    await hydrateRawPulledGraph(this.client, rawElements, service, this.concurrency, warnings, options);

    const workspaceIdtf =
      options?.workspaceIdtf ?? (typeof structAddrOrIdtf === 'string' ? structAddrOrIdtf : undefined);
    const assembled = assemblePulledProjection(rawElements, service, {
      rootAddr,
      workspaceIdtf,
      includeRootAsContour,
      isFullStructurePull: true,
      foldMainIdtf: options?.foldMainIdtf,
      existingIdByAddr: options?.existingIdByAddr,
      ledger: options?.ledger,
    });

    return {
      projection: assembled.projection,
      delta: assembled.delta,
      rootAddr,
      truncated,
      warnings: [...warnings, ...assembled.warnings],
    };
  }

  /** Pulls the bounded 1-hop neighborhood around `targetAddrOrIdtf` (`maxEdges` guards high-degree hubs). */
  async pullNeighborhood(targetAddrOrIdtf: ScAddr | string, options?: PullOptions): Promise<PullResult> {
    const targetAddr = await resolvePullTargetAddr(this.keynodes, targetAddrOrIdtf, options);
    const maxEdges = clampFiniteInt(options?.maxEdges, DEFAULT_MAX_EDGES, 0);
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
    const knownEndpointsByConn = new Map<ScAddr, readonly [ScAddr, ScAddr]>();
    for (const m of outgoingMatches) {
      const conn = getAliasAddr(m, '_conn', 1);
      const other = getAliasAddr(m, '_other', 2);
      if (conn > 0) {
        connectorAddrs.add(conn);
        if (other > 0) knownEndpointsByConn.set(conn, [targetAddr, other]);
      }
    }
    for (const m of incomingMatches) {
      const conn = getAliasAddr(m, '_conn', 1);
      const other = getAliasAddr(m, '_other', 0);
      if (conn > 0) {
        connectorAddrs.add(conn);
        if (other > 0 && !knownEndpointsByConn.has(conn)) knownEndpointsByConn.set(conn, [other, targetAddr]);
      }
    }

    let candidateConns = [...connectorAddrs].sort((a, b) => a - b);
    const isServiceRoot =
      targetAddr === service.nrelSystemIdtfAddr ||
      targetAddr === service.nrelMainIdtfAddr ||
      targetAddr === service.nrelFormatAddr;
    // Exclude already-hydrated service arcs (`nrel_system_identifier`, `nrel_main_idtf`, `nrel_format`) from `maxEdges` quota when truncating (M3).
    if (candidateConns.length > maxEdges && !isServiceRoot) {
      const relMatches = await this.client.searchByTemplate(
        makeForwardAnyRelationTemplate(targetAddr),
        undefined,
        options,
      );
      const serviceArcs = new Set<ScAddr>();
      const foldMain = options?.foldMainIdtf !== false;
      for (const m of relMatches) {
        const commonArc = getAliasAddr(m, '_arc', 1);
        const relAddr = getAliasAddr(m, '_rel', 3);
        const destAddr = getAliasAddr(m, '_dest', 2);
        if (commonArc <= 0) continue;
        if (service.nrelSystemIdtfAddr > 0 && relAddr === service.nrelSystemIdtfAddr) {
          serviceArcs.add(commonArc);
        } else if (foldMain && service.nrelMainIdtfAddr > 0 && relAddr === service.nrelMainIdtfAddr) {
          serviceArcs.add(commonArc);
        } else if (
          targetType.isLink() &&
          service.nrelFormatAddr > 0 &&
          relAddr === service.nrelFormatAddr &&
          service.formatIdtfByAddr.has(destAddr)
        ) {
          serviceArcs.add(commonArc);
        }
      }
      if (serviceArcs.size > 0) {
        candidateConns = candidateConns.filter((c) => !serviceArcs.has(c));
      }
    }

    const totalEdgeCount = candidateConns.length;
    const truncated = totalEdgeCount > maxEdges;
    const keptConns = truncated ? candidateConns.slice(0, maxEdges) : candidateConns;
    if (truncated) {
      warnings.push(
        `Truncated neighborhood of addr ${targetAddr}: showing ${keptConns.length} of ${totalEdgeCount} connectors`,
      );
    }

    const attrMatchesList = await mapWithConcurrency(keptConns, this.concurrency, async (connAddr) => {
      const matches = await this.client.searchByTemplate(
        triplesTemplate([
          [
            { type: 'type', value: ScType.Unknown, alias: '_attr' },
            { type: 'type', value: ScType.Connector, alias: '_attrArc' },
            { type: 'addr', value: connAddr },
          ],
        ]),
        undefined,
        options,
      );
      return { connAddr, matches };
    });

    const allSeedAddrs = new Set<ScAddr>([targetAddr, ...keptConns]);
    for (const { connAddr, matches } of attrMatchesList) {
      for (const m of matches) {
        const attrAddr = getAliasAddr(m, '_attr', 0);
        const attrArcAddr = getAliasAddr(m, '_attrArc', 1);
        if (attrAddr > 0) allSeedAddrs.add(attrAddr);
        if (attrArcAddr > 0) {
          allSeedAddrs.add(attrArcAddr);
          if (attrAddr > 0) knownEndpointsByConn.set(attrArcAddr, [attrAddr, connAddr]);
        }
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
      // Pre-populate directional arc endpoints to avoid redundant AFA RPCs (`CommonEdge` still resolves via AFA).
      if (scType.isConnector() && !scType.isCommonEdge()) {
        const endpoints = knownEndpointsByConn.get(addr);
        if (endpoints !== undefined) {
          raw.srcAddr = endpoints[0];
          raw.trgAddr = endpoints[1];
        }
      }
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

    // Pass `rootAddr: 0` so an arbitrary `unique[0]` (e.g. `nrel_main_idtf`) never suppresses folding (M5).
    const assembled = assemblePulledProjection(rawElements, service, {
      rootAddr: 0,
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
    const maxEdges = clampFiniteInt(options?.maxEdges, DEFAULT_MAX_EDGES, 0);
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
}
