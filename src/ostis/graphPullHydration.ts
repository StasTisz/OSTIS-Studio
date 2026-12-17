/*
 * Batched read-only hydration pipeline for `GraphPuller`:
 * O(1) `AFA` connector endpoint resolution, settled `sc-link` content reading, `nrel_format`
 * detection, and batched `nrel_system_identifier` + `nrel_main_idtf` lookup.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { isValidSystemIdtf } from '../core/model.ts';
import type { ScAddr } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import { NREL_FORMAT_IDTF } from './contentCodec.ts';
import type { PullServiceKeynodes, RawPulledElement } from './graphPullHelpers.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import type {
  ScBatchItemOutcome,
  ScLinkContentValue,
  ScRpcCallOptions,
  ScTemplateInput,
  ScTemplateMatch,
  ScTemplateParams,
  ScTemplateTriple,
} from './types.ts';

/** Builds a programmatic `triples` `ScTemplateInput`. */
export function triplesTemplate(triples: readonly ScTemplateTriple[]): ScTemplateInput {
  return { kind: 'triples', triples };
}

/** Builds an O(1) `AFA` template `[Unknown:_src, connAddr, Unknown:_trg]` for connector endpoints. */
export function makeAfaTemplate(connAddr: ScAddr): ScTemplateInput {
  return triplesTemplate([
    [
      { type: 'type', value: ScType.Unknown, alias: '_src' },
      { type: 'addr', value: connAddr },
      { type: 'type', value: ScType.Unknown, alias: '_trg' },
    ],
  ]);
}

/** Builds a reverse relation template `[Unknown:_target, VarCommonArc:_arc, linkAddr]` + `[relAddr, VarPermPosArc, _arc]`. */
export function makeReverseRelationTemplate(relAddr: ScAddr, linkAddr: ScAddr): ScTemplateInput {
  return triplesTemplate([
    [
      { type: 'type', value: ScType.Unknown, alias: '_target' },
      { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
      { type: 'addr', value: linkAddr },
    ],
    [
      { type: 'addr', value: relAddr },
      { type: 'type', value: ScType.VarPermPosArc },
      { type: 'alias', value: '_arc' },
    ],
  ]);
}

/** Builds a forward relation template `[srcAddr, VarCommonArc:_arc, Unknown:destAlias]` + `[relAddr, VarPermPosArc:_nrel, _arc]`. */
export function makeForwardRelationTemplate(srcAddr: ScAddr, relAddr: ScAddr, destAlias: string): ScTemplateInput {
  return triplesTemplate([
    [
      { type: 'addr', value: srcAddr },
      { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
      { type: 'type', value: ScType.Unknown, alias: destAlias },
    ],
    [
      { type: 'addr', value: relAddr },
      { type: 'type', value: ScType.VarPermPosArc, alias: '_nrel' },
      { type: 'alias', value: '_arc' },
    ],
  ]);
}

const KNOWN_FORMAT_IDTFS: readonly string[] = [
  'format_png',
  'format_jpeg',
  'format_jpg',
  'format_gif',
  'format_webp',
  'format_svg',
  'format_mp3',
  'format_wav',
  'format_ogg',
  'format_pdf',
  'format_bin',
  'format_binary',
  'format_url',
  'format_html',
  'format_json',
  'format_scs',
  'format_txt',
];

/** Narrow read-only protocol surface consumed by `GraphPuller` (implemented by `ScProtocolClient`). */
export interface ScGraphPullPort {
  checkElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]>;
  getLinkContentsSettled(
    addrs: readonly ScAddr[],
    options?: ScRpcCallOptions,
  ): Promise<ScBatchItemOutcome<ScLinkContentValue>[]>;
  searchLinksByContents(contents: readonly (string | number)[], options?: ScRpcCallOptions): Promise<ScAddr[][]>;
  searchLinksByContentSubstrings(substrings: readonly string[], options?: ScRpcCallOptions): Promise<ScAddr[][]>;
  searchByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: ScRpcCallOptions,
  ): Promise<ScTemplateMatch[]>;
}

/** Runs an async mapper with a strict concurrency cap to keep `sc-server` `m_ioThread` responsive. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const workers = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Extracts an `ScAddr` from a template match by alias name with positional fallback. */
export function getAliasAddr(match: ScTemplateMatch, alias: string, fallbackIndex: number): ScAddr {
  const idx = match.aliases[alias] ?? fallbackIndex;
  return match.addrs[idx] ?? 0;
}

/** Constructs an empty mutable `RawPulledElement` entry. */
export function makeRawElement(addr: ScAddr, scType: ScType): RawPulledElement {
  return {
    addr,
    scType,
    mainIdtfs: new Map(),
    memberOfContours: new Map(),
    isRootMember: false,
  };
}

/** Resolves read-only service keynodes (`nrel_main_idtf`, `nrel_system_identifier`, `nrel_format`, langs, formats). */
export async function loadPullServiceKeynodes(
  keynodes: KeynodeCache,
  languages: readonly string[],
  options?: ScRpcCallOptions,
): Promise<PullServiceKeynodes> {
  const idtfs = ['nrel_main_idtf', 'nrel_system_identifier', NREL_FORMAT_IDTF, ...languages, ...KNOWN_FORMAT_IDTFS];
  const found = await keynodes.findKeynodes(idtfs, options);

  const langIdtfByAddr = new Map<ScAddr, string>();
  for (const lang of languages) {
    const addr = found.get(lang) ?? 0;
    if (addr > 0) langIdtfByAddr.set(addr, lang);
  }

  const formatIdtfByAddr = new Map<ScAddr, string>();
  for (const fmt of KNOWN_FORMAT_IDTFS) {
    const addr = found.get(fmt) ?? 0;
    if (addr > 0) formatIdtfByAddr.set(addr, fmt);
  }

  return {
    nrelMainIdtfAddr: found.get('nrel_main_idtf') ?? 0,
    nrelSystemIdtfAddr: found.get('nrel_system_identifier') ?? 0,
    nrelFormatAddr: found.get(NREL_FORMAT_IDTF) ?? 0,
    langIdtfByAddr,
    formatIdtfByAddr,
  };
}

/**
 * Hydrates connector endpoints via O(1) `AFA` (including missing endpoints), reads `sc-link`
 * contents via `getLinkContentsSettled`, resolves `nrel_format`, and hydrates identifiers.
 */
export async function hydrateRawPulledGraph(
  client: ScGraphPullPort,
  rawElements: Map<ScAddr, RawPulledElement>,
  service: PullServiceKeynodes,
  concurrency: number,
  warnings: string[],
  options?: ScRpcCallOptions,
): Promise<void> {
  // 1. O(1) AFA connector endpoint lookup (iterated up to 8 hops for pair-on-pair chains).
  const resolvedConnectors = new Set<ScAddr>();
  for (let pass = 0; pass < 8; pass++) {
    const pendingConnectors: ScAddr[] = [];
    for (const el of rawElements.values()) {
      if (el.scType.isConnector() && !resolvedConnectors.has(el.addr)) pendingConnectors.push(el.addr);
    }
    if (pendingConnectors.length === 0) break;

    const afaResults = await mapWithConcurrency(pendingConnectors, concurrency, async (connAddr) => {
      const matches = await client.searchByTemplate(makeAfaTemplate(connAddr), undefined, options);
      return { connAddr, match: matches[0] };
    });

    const missingEndpoints = new Set<ScAddr>();
    for (const { connAddr, match } of afaResults) {
      resolvedConnectors.add(connAddr);
      const el = rawElements.get(connAddr);
      if (el === undefined || match === undefined) continue;
      const src = getAliasAddr(match, '_src', 0);
      const trg = getAliasAddr(match, '_trg', 2);
      if (src > 0 && trg > 0) {
        el.srcAddr = src;
        el.trgAddr = trg;
        if (!rawElements.has(src)) missingEndpoints.add(src);
        if (!rawElements.has(trg)) missingEndpoints.add(trg);
      }
    }

    if (missingEndpoints.size === 0) break;
    const missingList = [...missingEndpoints];
    const missingTypes = await client.checkElements(missingList, options);
    for (let i = 0; i < missingList.length; i++) {
      const addr = missingList[i]!;
      const scType = missingTypes[i]!;
      if (scType.value === 0) continue;
      const raw = makeRawElement(addr, scType);
      raw.isRootMember = true;
      rawElements.set(addr, raw);
    }
  }

  // 2. Batch-read all `sc-link` contents with shifted-error realignment.
  const linkAddrs: ScAddr[] = [];
  for (const el of rawElements.values()) {
    if (el.scType.isLink()) linkAddrs.push(el.addr);
  }
  if (linkAddrs.length > 0) {
    const outcomes = await client.getLinkContentsSettled(linkAddrs, options);
    for (let i = 0; i < linkAddrs.length; i++) {
      const addr = linkAddrs[i]!;
      const outcome = outcomes[i]!;
      const el = rawElements.get(addr);
      if (el === undefined) continue;
      if (outcome.ok) el.linkContent = outcome.value;
      else warnings.push(`Could not read content of link addr ${addr}: ${outcome.error}`);
    }
  }

  // 3. Hydrate `nrel_format` for links.
  if (linkAddrs.length > 0 && service.nrelFormatAddr > 0) {
    const formatResults = await mapWithConcurrency(linkAddrs, concurrency, async (linkAddr) => {
      const matches = await client.searchByTemplate(
        makeForwardRelationTemplate(linkAddr, service.nrelFormatAddr, '_fmt'),
        undefined,
        options,
      );
      return { linkAddr, match: matches[0] };
    });
    for (const { linkAddr, match } of formatResults) {
      if (match === undefined) continue;
      const fmtAddr = getAliasAddr(match, '_fmt', 2);
      const fmtIdtf = service.formatIdtfByAddr.get(fmtAddr);
      if (fmtIdtf !== undefined) {
        const el = rawElements.get(linkAddr)!;
        el.formatIdtf = fmtIdtf;
        el.formatRecord = {
          formatIdtf: fmtIdtf,
          commonArcAddr: getAliasAddr(match, '_arc', 1),
          nrelArcAddr: getAliasAddr(match, '_nrel', 4),
        };
      }
    }
  }

  // 4. Hydrate `nrel_system_identifier` and `nrel_main_idtf`.
  await hydratePulledIdentifiers(client, rawElements, service, concurrency, options);
}

/** Hydrates `nrel_system_identifier` and `nrel_main_idtf` labels for all elements in `rawElements`. */
export async function hydratePulledIdentifiers(
  client: ScGraphPullPort,
  rawElements: Map<ScAddr, RawPulledElement>,
  service: PullServiceKeynodes,
  concurrency: number,
  options?: ScRpcCallOptions,
): Promise<void> {
  const addrs = [...rawElements.keys()];
  if (addrs.length === 0) return;

  const pendingSys: Array<{
    readonly targetAddr: ScAddr;
    readonly linkAddr: ScAddr;
    readonly commonArcAddr: ScAddr;
    readonly nrelArcAddr: ScAddr;
  }> = [];
  const pendingMain: Array<{
    readonly targetAddr: ScAddr;
    readonly lang: string;
    readonly linkAddr: ScAddr;
    readonly commonArcAddr: ScAddr;
    readonly nrelArcAddr: ScAddr;
    readonly langArcAddr: ScAddr;
  }> = [];
  const linksToRead = new Set<ScAddr>();

  if (service.nrelSystemIdtfAddr > 0) {
    const sysMatchesList = await mapWithConcurrency(addrs, concurrency, async (addr) => {
      const matches = await client.searchByTemplate(
        makeForwardRelationTemplate(addr, service.nrelSystemIdtfAddr, '_link'),
        undefined,
        options,
      );
      return { addr, match: matches[0] };
    });

    for (const { addr, match } of sysMatchesList) {
      if (match === undefined) continue;
      const linkAddr = getAliasAddr(match, '_link', 2);
      if (linkAddr <= 0) continue;
      pendingSys.push({
        targetAddr: addr,
        linkAddr,
        commonArcAddr: getAliasAddr(match, '_arc', 1),
        nrelArcAddr: getAliasAddr(match, '_nrel', 4),
      });
      linksToRead.add(linkAddr);
    }
  }

  if (service.nrelMainIdtfAddr > 0 && service.langIdtfByAddr.size > 0) {
    const mainMatchesList = await mapWithConcurrency(addrs, concurrency, async (addr) => {
      const matches = await client.searchByTemplate(
        {
          kind: 'triples',
          triples: [
            [
              { type: 'addr', value: addr },
              { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
              { type: 'type', value: ScType.Unknown, alias: '_link' },
            ],
            [
              { type: 'addr', value: service.nrelMainIdtfAddr },
              { type: 'type', value: ScType.VarPermPosArc, alias: '_nrel' },
              { type: 'alias', value: '_arc' },
            ],
            [
              { type: 'type', value: ScType.Unknown, alias: '_lang' },
              { type: 'type', value: ScType.VarPermPosArc, alias: '_langArc' },
              { type: 'alias', value: '_link' },
            ],
          ],
        },
        undefined,
        options,
      );
      return { addr, matches };
    });

    for (const { addr, matches } of mainMatchesList) {
      for (const match of matches) {
        const langAddr = getAliasAddr(match, '_lang', 6);
        const lang = service.langIdtfByAddr.get(langAddr);
        if (lang === undefined) continue;
        const linkAddr = getAliasAddr(match, '_link', 2);
        if (linkAddr <= 0) continue;
        pendingMain.push({
          targetAddr: addr,
          lang,
          linkAddr,
          commonArcAddr: getAliasAddr(match, '_arc', 1),
          nrelArcAddr: getAliasAddr(match, '_nrel', 4),
          langArcAddr: getAliasAddr(match, '_langArc', 7),
        });
        linksToRead.add(linkAddr);
      }
    }
  }

  if (linksToRead.size === 0) return;
  const linkList = [...linksToRead];
  const outcomes = await client.getLinkContentsSettled(linkList, options);
  const textByLink = new Map<ScAddr, string>();
  for (let i = 0; i < linkList.length; i++) {
    const outcome = outcomes[i]!;
    if (outcome.ok && typeof outcome.value.value === 'string') {
      textByLink.set(linkList[i]!, outcome.value.value);
    }
  }

  for (const item of pendingSys) {
    const text = textByLink.get(item.linkAddr);
    if (text === undefined || !isValidSystemIdtf(text)) continue;
    const el = rawElements.get(item.targetAddr);
    if (el === undefined) continue;
    el.systemIdtf = text;
    el.systemIdtfRecord = {
      idtf: text,
      linkAddr: item.linkAddr,
      commonArcAddr: item.commonArcAddr,
      nrelArcAddr: item.nrelArcAddr,
    };
  }

  for (const item of pendingMain) {
    const text = textByLink.get(item.linkAddr);
    if (text === undefined || text.length === 0) continue;
    const el = rawElements.get(item.targetAddr);
    if (el === undefined || el.mainIdtfs.has(item.lang)) continue;
    el.mainIdtfs.set(item.lang, {
      text,
      record: {
        linkAddr: item.linkAddr,
        commonArcAddr: item.commonArcAddr,
        nrelArcAddr: item.nrelArcAddr,
        langArcAddr: item.langArcAddr,
        text,
      },
    });
  }
}
