/*
 * Batched read-only hydration pipeline for `GraphPuller`:
 * - O(1) `AFA` connector endpoint resolution (skipping connectors already resolved by caller).
 * - Unified 1-RPC-per-element relation hydration (`nrel_system_identifier`, `nrel_main_idtf`, `nrel_format`),
 *   followed by targeted language-tag lookup ONLY on discovered `nrel_main_idtf` links.
 * - Settled `sc-link` content reading with shifted-error realignment.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { isValidSystemIdtf } from '../core/model.ts';
import type { ScAddr } from '../core/ostisBoundary.ts';
import { ScType } from '../core/scType.ts';
import { NREL_FORMAT_IDTF } from './contentCodec.ts';
import type { PullServiceKeynodes, RawPulledElement } from './graphPullHelpers.ts';
import type { KeynodeCache } from './keynodeCache.ts';
import {
  ScServerError,
  type ScBatchItemOutcome,
  type ScLinkContentValue,
  type ScRpcCallOptions,
  type ScTemplateInput,
  type ScTemplateMatch,
  type ScTemplateParams,
  type ScTemplateTriple,
} from './types.ts';

/** Resolves a target `ScAddr` or `system_idtf` string read-only, throwing on invalid/missing targets. */
export async function resolvePullTargetAddr(
  keynodes: KeynodeCache,
  target: ScAddr | string,
  options?: ScRpcCallOptions,
): Promise<ScAddr> {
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
  const found = await keynodes.findKeynode(trimmed, options);
  if (found === null || found <= 0) {
    throw new ScServerError('RPC_ERROR', `Element with system identifier "${trimmed}" was not found in sc-memory`);
  }
  return found;
}

/** Finds link `ScAddr`s matching `query` via substring search, degrading to exact match if disabled. */
export async function findLinkAddrsByTextQuery(
  client: ScGraphPullPort,
  query: string,
  options?: ScRpcCallOptions,
): Promise<ScAddr[]> {
  try {
    const rows = await client.searchLinksByContentSubstrings([query], options);
    return rows[0] ?? [];
  } catch (err) {
    if (err instanceof ScServerError && err.code === 'RPC_ERROR') {
      const rows = await client.searchLinksByContents([query], options);
      return rows[0] ?? [];
    }
    throw err;
  }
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

const UNSAFE_RECORD_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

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

/** True when `lang` is a valid non-prototype-polluting language system identifier. */
export function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && !UNSAFE_RECORD_KEYS.has(key);
}

/** Clamps an optional numeric config value to an integer `>= min`, falling back on `NaN`/`Infinity`. */
export function clampFiniteInt(value: number | undefined, fallback: number, min: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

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

/** Builds a unified reverse relation template `[Unknown:_target, VarCommonArc:_arc, linkAddr]` + `[Unknown:_rel, VarPermPosArc, _arc]`. */
export function makeReverseAnyRelationTemplate(linkAddr: ScAddr): ScTemplateInput {
  return triplesTemplate([
    [
      { type: 'type', value: ScType.Unknown, alias: '_target' },
      { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
      { type: 'addr', value: linkAddr },
    ],
    [
      { type: 'type', value: ScType.Unknown, alias: '_rel' },
      { type: 'type', value: ScType.VarPermPosArc },
      { type: 'alias', value: '_arc' },
    ],
  ]);
}

/** Builds a unified forward relation template `[srcAddr, VarCommonArc:_arc, Unknown:_dest]` + `[Unknown:_rel, VarPermPosArc:_nrel, _arc]`. */
function makeForwardAnyRelationTemplate(srcAddr: ScAddr): ScTemplateInput {
  return triplesTemplate([
    [
      { type: 'addr', value: srcAddr },
      { type: 'type', value: ScType.VarCommonArc, alias: '_arc' },
      { type: 'type', value: ScType.Unknown, alias: '_dest' },
    ],
    [
      { type: 'type', value: ScType.Unknown, alias: '_rel' },
      { type: 'type', value: ScType.VarPermPosArc, alias: '_nrel' },
      { type: 'alias', value: '_arc' },
    ],
  ]);
}

/** Runs an async mapper with a strict concurrency cap to keep `sc-server` `m_ioThread` responsive. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(clampFiniteInt(concurrency, 16, 1), items.length));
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
    if (addr > 0 && isSafeRecordKey(lang)) langIdtfByAddr.set(addr, lang);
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
 * Hydrates connector endpoints via O(1) `AFA` (skipping connectors whose endpoints are already known),
 * then concurrently reads `sc-link` contents and unified relations (`nrel_system_identifier`,
 * `nrel_main_idtf`, and `nrel_format`) in a single pass per element.
 */
export async function hydrateRawPulledGraph(
  client: ScGraphPullPort,
  rawElements: Map<ScAddr, RawPulledElement>,
  service: PullServiceKeynodes,
  concurrency: number,
  warnings: string[],
  options?: ScRpcCallOptions,
): Promise<void> {
  // 1. O(1) AFA connector endpoint lookup (only for connectors missing `srcAddr`/`trgAddr`, max 8 hops).
  const resolvedConnectors = new Set<ScAddr>();
  for (let pass = 0; pass < 8; pass++) {
    const pendingConnectors: ScAddr[] = [];
    const missingEndpoints = new Set<ScAddr>();

    for (const el of rawElements.values()) {
      if (!el.scType.isConnector() || resolvedConnectors.has(el.addr)) continue;
      if (el.srcAddr !== undefined && el.trgAddr !== undefined) {
        resolvedConnectors.add(el.addr);
        if (!rawElements.has(el.srcAddr)) missingEndpoints.add(el.srcAddr);
        if (!rawElements.has(el.trgAddr)) missingEndpoints.add(el.trgAddr);
      } else {
        pendingConnectors.push(el.addr);
      }
    }

    if (pendingConnectors.length > 0) {
      const afaResults = await mapWithConcurrency(pendingConnectors, concurrency, async (connAddr) => {
        const matches = await client.searchByTemplate(makeAfaTemplate(connAddr), undefined, options);
        return { connAddr, match: matches[0] };
      });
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

  // 2. Run `sc-link` content reading and unified relation hydration (`systemIdtf`, `mainIdtf`, `format`) in parallel!
  const linkAddrs: ScAddr[] = [];
  for (const el of rawElements.values()) {
    if (el.scType.isLink()) linkAddrs.push(el.addr);
  }

  const readLinksPromise =
    linkAddrs.length > 0
      ? client.getLinkContentsSettled(linkAddrs, options).then((outcomes) => {
          for (let i = 0; i < linkAddrs.length; i++) {
            const addr = linkAddrs[i]!;
            const outcome = outcomes[i]!;
            const el = rawElements.get(addr);
            if (el === undefined) continue;
            if (outcome.ok) el.linkContent = outcome.value;
            else warnings.push(`Could not read content of link addr ${addr}: ${outcome.error}`);
          }
        })
      : Promise.resolve();

  await Promise.all([
    readLinksPromise,
    hydratePulledIdentifiers(client, rawElements, service, concurrency, options, true),
  ]);
}

/**
 * Unified 1-RPC-per-element relation hydration for `nrel_system_identifier`, `nrel_main_idtf`,
 * and optionally `nrel_format`, followed by targeted language-tag lookup only on discovered
 * `nrel_main_idtf` links and a single batched `getLinkContentsSettled`.
 */
export async function hydratePulledIdentifiers(
  client: ScGraphPullPort,
  rawElements: Map<ScAddr, RawPulledElement>,
  service: PullServiceKeynodes,
  concurrency: number,
  options?: ScRpcCallOptions,
  includeFormats = false,
): Promise<void> {
  const addrs = [...rawElements.keys()];
  if (addrs.length === 0) return;

  const wantSys = service.nrelSystemIdtfAddr > 0;
  const wantMain = service.nrelMainIdtfAddr > 0 && service.langIdtfByAddr.size > 0;
  const wantFmt = includeFormats && service.nrelFormatAddr > 0 && service.formatIdtfByAddr.size > 0;
  if (!wantSys && !wantMain && !wantFmt) return;

  const relResults = await mapWithConcurrency(addrs, concurrency, async (addr) => {
    const matches = await client.searchByTemplate(makeForwardAnyRelationTemplate(addr), undefined, options);
    return { addr, matches };
  });

  const pendingSys: Array<{
    readonly targetAddr: ScAddr;
    readonly linkAddr: ScAddr;
    readonly commonArcAddr: ScAddr;
    readonly nrelArcAddr: ScAddr;
  }> = [];
  const pendingMainRaw: Array<{
    readonly targetAddr: ScAddr;
    readonly linkAddr: ScAddr;
    readonly commonArcAddr: ScAddr;
    readonly nrelArcAddr: ScAddr;
  }> = [];
  const uniqueMainLinks = new Set<ScAddr>();
  const linksToRead = new Set<ScAddr>();

  for (const { addr, matches } of relResults) {
    const el = rawElements.get(addr);
    if (el === undefined) continue;

    for (const match of matches) {
      const commonArcAddr = getAliasAddr(match, '_arc', 1);
      const destAddr = getAliasAddr(match, '_dest', 2);
      const relAddr = getAliasAddr(match, '_rel', 3);
      const nrelArcAddr = getAliasAddr(match, '_nrel', 4);
      if (destAddr <= 0) continue;

      if (wantSys && relAddr === service.nrelSystemIdtfAddr) {
        pendingSys.push({ targetAddr: addr, linkAddr: destAddr, commonArcAddr, nrelArcAddr });
        linksToRead.add(destAddr);
      } else if (wantMain && relAddr === service.nrelMainIdtfAddr) {
        pendingMainRaw.push({ targetAddr: addr, linkAddr: destAddr, commonArcAddr, nrelArcAddr });
        uniqueMainLinks.add(destAddr);
        linksToRead.add(destAddr);
      } else if (wantFmt && el.scType.isLink() && relAddr === service.nrelFormatAddr && el.formatIdtf === undefined) {
        const fmtIdtf = service.formatIdtfByAddr.get(destAddr);
        if (fmtIdtf !== undefined) {
          el.formatIdtf = fmtIdtf;
          el.formatRecord = { formatIdtf: fmtIdtf, commonArcAddr, nrelArcAddr };
        }
      }
    }
  }

  // Query language tags ONLY for actual `nrel_main_idtf` links, in parallel with reading all link texts!
  const mainLinkList = [...uniqueMainLinks];
  const langQueryPromise =
    mainLinkList.length > 0
      ? mapWithConcurrency(mainLinkList, concurrency, async (linkAddr) => {
          const matches = await client.searchByTemplate(
            triplesTemplate([
              [
                { type: 'type', value: ScType.Unknown, alias: '_lang' },
                { type: 'type', value: ScType.VarPermPosArc, alias: '_langArc' },
                { type: 'addr', value: linkAddr },
              ],
            ]),
            undefined,
            options,
          );
          return { linkAddr, matches };
        })
      : Promise.resolve<Array<{ readonly linkAddr: ScAddr; readonly matches: ScTemplateMatch[] }>>([]);

  const linkList = [...linksToRead];
  const contentPromise = linkList.length > 0 ? client.getLinkContentsSettled(linkList, options) : Promise.resolve([]);

  const [langResults, outcomes] = await Promise.all([langQueryPromise, contentPromise]);

  const textByLink = new Map<ScAddr, string>();
  for (let i = 0; i < linkList.length; i++) {
    const outcome = outcomes[i]!;
    if (outcome.ok && typeof outcome.value.value === 'string') {
      textByLink.set(linkList[i]!, outcome.value.value);
    }
  }

  const langsByLink = new Map<ScAddr, Array<{ readonly lang: string; readonly langArcAddr: ScAddr }>>();
  for (const { linkAddr, matches } of langResults) {
    const foundLangs: Array<{ readonly lang: string; readonly langArcAddr: ScAddr }> = [];
    for (const m of matches) {
      const langAddr = getAliasAddr(m, '_lang', 0);
      const lang = service.langIdtfByAddr.get(langAddr);
      if (lang !== undefined) {
        foundLangs.push({ lang, langArcAddr: getAliasAddr(m, '_langArc', 1) });
      }
    }
    if (foundLangs.length > 0) langsByLink.set(linkAddr, foundLangs);
  }

  for (const item of pendingSys) {
    const text = textByLink.get(item.linkAddr);
    if (text === undefined || !isValidSystemIdtf(text)) continue;
    const el = rawElements.get(item.targetAddr);
    if (el === undefined || el.systemIdtf !== undefined) continue;
    el.systemIdtf = text;
    el.systemIdtfRecord = {
      idtf: text,
      linkAddr: item.linkAddr,
      commonArcAddr: item.commonArcAddr,
      nrelArcAddr: item.nrelArcAddr,
    };
  }

  const mainLinkRefCounts = new Map<ScAddr, number>();
  for (const item of pendingMainRaw) {
    mainLinkRefCounts.set(item.linkAddr, (mainLinkRefCounts.get(item.linkAddr) ?? 0) + 1);
  }

  for (const item of pendingMainRaw) {
    const text = textByLink.get(item.linkAddr);
    if (text === undefined || text.length === 0) continue;
    const langs = langsByLink.get(item.linkAddr);
    if (langs === undefined) continue;
    const el = rawElements.get(item.targetAddr);
    if (el === undefined) continue;
    const isSharedLink = (mainLinkRefCounts.get(item.linkAddr) ?? 0) > 1;
    for (const { lang, langArcAddr } of langs) {
      if (el.mainIdtfs.has(lang)) continue;
      el.mainIdtfs.set(lang, {
        text,
        ...(isSharedLink
          ? {}
          : {
              record: {
                linkAddr: item.linkAddr,
                commonArcAddr: item.commonArcAddr,
                nrelArcAddr: item.nrelArcAddr,
                langArcAddr,
                text,
              },
            }),
      });
    }
  }
}
