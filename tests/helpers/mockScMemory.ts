/*
 * High-fidelity in-memory `sc-machine@0.10.2` simulator for Phase 2.2 Pull/Push tests.
 * Faithfully replicates:
 * - `PrepareType` / `UpConstType()` trap (`Var*` template slots skip variable elements!)
 * - Strict `create_elements` `ref < index` validation and link content typing
 * - Recursive cascade-erase of incident connectors on `delete_elements`
 * - `nrel_system_identifier` lookup for `keynodes: find` / `resolve`
 * - `content: get` returning `"string"` for `"binary"` links (exact `0.10.2` quirk)
 * - Optional fault injection for rollback and substring-search fallback tests
 */

import type { ScAddr } from '../../src/core/ostisBoundary.ts';
import { SC_TYPE_CONST, SC_TYPE_VAR, ScType } from '../../src/core/scType.ts';
import type { ScGraphPullPort } from '../../src/ostis/graphPuller.ts';
import type { ScGraphPushPort } from '../../src/ostis/graphPusher.ts';
import type { ScKeynodeQueryPort } from '../../src/ostis/keynodeCache.ts';
import {
  SC_LINK_CONTENT_TYPE,
  ScServerError,
  type ScBatchItemOutcome,
  type ScConstructionItem,
  type ScKeynodeRequest,
  type ScLinkContentKind,
  type ScLinkContentValue,
  type ScSetLinkContentItem,
  type ScTemplateInput,
  type ScTemplateMatch,
  type ScTemplateTripleItem,
} from '../../src/ostis/types.ts';
import { toLinkContentTypeCode, unwrapScTypeBits } from '../../src/ostis/wireCodec.ts';

interface StoredElement {
  readonly addr: ScAddr;
  readonly type: ScType;
  readonly src?: ScAddr;
  readonly trg?: ScAddr;
  contentType?: 'int' | 'float' | 'string';
  contentValue?: string | number;
}

/** Replicates `sc-machine/sc_template_search.cpp:580` `PrepareType -> UpConstType()`. */
function upConstType(bits: number): number {
  if ((bits & SC_TYPE_VAR) !== 0) {
    return (bits & ~SC_TYPE_VAR) | SC_TYPE_CONST;
  }
  return bits;
}

/** Checks whether element `actual` satisfies template `required` bitmask (after `UpConstType`). */
function matchesTemplateType(actualBits: number, requiredBits: number): boolean {
  const effective = upConstType(requiredBits);
  if (effective === 0) return true;
  return (actualBits & effective) === effective;
}

/**
 * In-memory `sc-machine@0.10.2` protocol simulator implementing pull, push, and keynode ports.
 */
export class MockScMemory implements ScGraphPullPort, ScGraphPushPort, ScKeynodeQueryPort {
  private nextAddr = 1;
  private readonly elements = new Map<ScAddr, StoredElement>();

  readonly rpcCounts = {
    checkElements: 0,
    createElements: 0,
    deleteElements: 0,
    setLinkContents: 0,
    getLinkContentsSettled: 0,
    searchLinksByContents: 0,
    searchLinksByContentSubstrings: 0,
    queryKeynodes: 0,
    searchByTemplate: 0,
  };

  /** Optional fault-injection knobs for testing error paths and rollbacks. */
  disableSubstringSearch = false;
  failNextSetLinkContentsError: Error | null = null;
  failNextCreateElementsError: Error | null = null;
  failNextDeleteElementsError: Error | null = null;
  readonly unreadableLinkAddrs = new Set<ScAddr>();

  constructor() {
    // Bootstrap core system keynodes matching live `ostis/sc-machine:0.10.2`.
    const nrelSys = this.allocElement(ScType.ConstNodeNonRole);
    this.attachSystemIdtfInternal(nrelSys, 'nrel_system_identifier', nrelSys);
    this.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
    this.seedKeynode('nrel_format', ScType.ConstNodeNonRole);
    this.seedKeynode('nrel_inclusion', ScType.ConstNodeNonRole);
    this.seedKeynode('lang_ru', ScType.ConstNodeClass);
    this.seedKeynode('lang_en', ScType.ConstNodeClass);
  }

  /** Number of live elements currently in simulated `sc-memory`. */
  get size(): number {
    return this.elements.size;
  }

  /** Returns `true` if `addr` currently exists in simulated `sc-memory`. */
  has(addr: ScAddr): boolean {
    return this.elements.has(addr);
  }

  /** Returns stored element type (`ScType.Unknown` if absent). */
  getType(addr: ScAddr): ScType {
    return this.elements.get(addr)?.type ?? ScType.Unknown;
  }

  /** Returns all live element addresses. */
  allAddrs(): ScAddr[] {
    return [...this.elements.keys()];
  }

  /** Seeds a named keynode synchronously in test setup. */
  seedKeynode(idtf: string, type: ScType = ScType.ConstNode): ScAddr {
    const existing = this.findBySystemIdtfSync(idtf);
    if (existing > 0) return existing;
    const addr = this.allocElement(type);
    const nrelSys = this.findBySystemIdtfSync('nrel_system_identifier');
    if (nrelSys > 0) this.attachSystemIdtfInternal(addr, idtf, nrelSys);
    return addr;
  }

  /** Seeds a node/link/edge synchronously in test setup. */
  seedNode(type: ScType): ScAddr {
    return this.allocElement(type);
  }

  seedLink(type: ScType, value: string | number, kind: ScLinkContentKind = 'string'): ScAddr {
    const addr = this.allocElement(type);
    const el = this.elements.get(addr)!;
    el.contentType = kind === 'binary' ? 'string' : kind;
    el.contentValue = value;
    return addr;
  }

  seedEdge(type: ScType, src: ScAddr, trg: ScAddr): ScAddr {
    if (!this.elements.has(src) || !this.elements.has(trg)) {
      throw new Error(`seedEdge: missing endpoint (${src} -> ${trg})`);
    }
    return this.allocElement(type, src, trg);
  }

  seedMainIdtf(
    targetAddr: ScAddr,
    langIdtf: string,
    text: string,
  ): {
    linkAddr: ScAddr;
    commonArcAddr: ScAddr;
    nrelArcAddr: ScAddr;
    langArcAddr: ScAddr;
  } {
    const nrelMain = this.seedKeynode('nrel_main_idtf', ScType.ConstNodeNonRole);
    const langAddr = this.seedKeynode(langIdtf, ScType.ConstNodeClass);
    const linkAddr = this.seedLink(ScType.ConstNodeLink, text, 'string');
    const commonArcAddr = this.seedEdge(ScType.ConstCommonArc, targetAddr, linkAddr);
    const nrelArcAddr = this.seedEdge(ScType.ConstPermPosArc, nrelMain, commonArcAddr);
    const langArcAddr = this.seedEdge(ScType.ConstPermPosArc, langAddr, linkAddr);
    return { linkAddr, commonArcAddr, nrelArcAddr, langArcAddr };
  }

  /* ----------------------------------------------------- Protocol Port Methods */

  async checkElements(addrs: readonly ScAddr[]): Promise<ScType[]> {
    this.rpcCounts.checkElements++;
    return addrs.map((addr) => this.elements.get(addr)?.type ?? ScType.Unknown);
  }

  async createElements(items: readonly ScConstructionItem[]): Promise<ScAddr[]> {
    this.rpcCounts.createElements++;
    if (this.failNextCreateElementsError !== null) {
      const err = this.failNextCreateElementsError;
      this.failNextCreateElementsError = null;
      throw err;
    }

    const created: ScAddr[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const bits = unwrapScTypeBits(item.type);
      const scType = new ScType(bits);

      if (item.el === 'node') {
        if (!scType.isNode() || scType.isLink()) {
          throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: expected non-link node`);
        }
        created.push(this.allocElement(scType));
        continue;
      }

      if (item.el === 'link') {
        if (!scType.isLink()) {
          throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: expected link`);
        }
        const code = toLinkContentTypeCode(item.contentType);
        const addr = this.allocElement(scType);
        const el = this.elements.get(addr)!;
        el.contentType =
          code === SC_LINK_CONTENT_TYPE.Int ? 'int' : code === SC_LINK_CONTENT_TYPE.Float ? 'float' : 'string';
        el.contentValue = item.content;
        created.push(addr);
        continue;
      }

      if (!scType.isConnector()) {
        throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: expected connector`);
      }
      const resolveEnd = (ref: { readonly type: 'addr' | 'ref'; readonly value: number }): ScAddr => {
        if (ref.type === 'ref') {
          if (!Number.isInteger(ref.value) || ref.value < 0 || ref.value >= i) {
            throw new ScServerError('VALIDATION_ERROR', `Mock create_elements[${i}]: invalid ref ${ref.value}`);
          }
          return created[ref.value]!;
        }
        if (!this.elements.has(ref.value)) {
          throw new ScServerError('RPC_ERROR', `Mock create_elements[${i}]: endpoint addr ${ref.value} does not exist`);
        }
        return ref.value;
      };
      const src = resolveEnd(item.src);
      const trg = resolveEnd(item.trg);
      created.push(this.allocElement(scType, src, trg));
    }

    return created;
  }

  async deleteElements(addrs: readonly ScAddr[]): Promise<boolean> {
    this.rpcCounts.deleteElements++;
    if (this.failNextDeleteElementsError !== null) {
      const err = this.failNextDeleteElementsError;
      this.failNextDeleteElementsError = null;
      throw err;
    }

    // Cascade-erase incident connectors recursively, matching `sc-memory` semantics.
    const queue = [...addrs];
    while (queue.length > 0) {
      const target = queue.shift()!;
      if (!this.elements.has(target)) continue;
      this.elements.delete(target);
      for (const el of this.elements.values()) {
        if (el.src === target || el.trg === target) {
          queue.push(el.addr);
        }
      }
    }
    return true;
  }

  async setLinkContents(items: readonly ScSetLinkContentItem[]): Promise<boolean[]> {
    this.rpcCounts.setLinkContents++;
    if (this.failNextSetLinkContentsError !== null) {
      const err = this.failNextSetLinkContentsError;
      this.failNextSetLinkContentsError = null;
      throw err;
    }
    return items.map((item) => {
      const el = this.elements.get(item.addr);
      if (el === undefined || !el.type.isLink()) {
        throw new ScServerError('RPC_ERROR', `Mock content[set]: addr ${item.addr} is not a live link`);
      }
      el.contentType = item.type === 'binary' ? 'string' : item.type;
      el.contentValue = item.data;
      return true;
    });
  }

  async getLinkContentsSettled(addrs: readonly ScAddr[]): Promise<ScBatchItemOutcome<ScLinkContentValue>[]> {
    this.rpcCounts.getLinkContentsSettled++;
    return addrs.map((addr) => {
      if (this.unreadableLinkAddrs.has(addr)) {
        return { ok: false, error: `Simulated unreadable link ${addr}` };
      }
      const el = this.elements.get(addr);
      if (el === undefined || !el.type.isLink()) {
        return { ok: false, error: `Addr ${addr} is not a live link` };
      }
      return {
        ok: true,
        value: {
          type: el.contentType ?? 'string',
          value: el.contentValue ?? '',
        },
      };
    });
  }

  async searchLinksByContents(contents: readonly (string | number)[]): Promise<ScAddr[][]> {
    this.rpcCounts.searchLinksByContents++;
    return contents.map((query) => {
      const hits: ScAddr[] = [];
      for (const el of this.elements.values()) {
        if (el.type.isLink() && el.contentValue === query) hits.push(el.addr);
      }
      return hits;
    });
  }

  async searchLinksByContentSubstrings(substrings: readonly string[]): Promise<ScAddr[][]> {
    this.rpcCounts.searchLinksByContentSubstrings++;
    if (this.disableSubstringSearch) {
      throw new ScServerError('RPC_ERROR', 'search_by_substring is disabled', { action: 'content' });
    }
    return substrings.map((sub) => {
      const lower = sub.toLowerCase();
      const hits: ScAddr[] = [];
      for (const el of this.elements.values()) {
        if (el.type.isLink() && typeof el.contentValue === 'string' && el.contentValue.toLowerCase().includes(lower)) {
          hits.push(el.addr);
        }
      }
      return hits;
    });
  }

  async queryKeynodes(requests: readonly ScKeynodeRequest[]): Promise<ScAddr[]> {
    this.rpcCounts.queryKeynodes++;
    return requests.map((req) => {
      const found = this.findBySystemIdtfSync(req.idtf);
      if (found > 0) return found;
      if (req.command === 'find') return 0;
      const scType = new ScType(unwrapScTypeBits(req.elType));
      return this.seedKeynode(req.idtf, scType);
    });
  }

  async searchByTemplate(template: ScTemplateInput): Promise<ScTemplateMatch[]> {
    this.rpcCounts.searchByTemplate++;
    if (template.kind !== 'triples') {
      return [];
    }

    const triples = template.triples;
    // Enforce live `sc-machine` `sc_template.cpp:358`: constant `ScType` slots are forbidden in `search_template`!
    for (const triple of triples) {
      for (const item of triple) {
        if (item.type === 'type') {
          const bits = unwrapScTypeBits(item.value);
          if ((bits & SC_TYPE_CONST) !== 0) {
            throw new ScServerError(
              'RPC_ERROR',
              `InvalidParams: Specified sc-type 0x${bits.toString(16)} for sc-template item is constant sc-type`,
              { action: 'search_template' },
            );
          }
        }
      }
    }
    const aliases: Record<string, number> = {};
    for (let t = 0; t < triples.length; t++) {
      const triple = triples[t]!;
      for (let slot = 0; slot < 3; slot++) {
        const item = triple[slot]!;
        const col = t * 3 + slot;
        if (item.alias !== undefined && item.alias.length > 0 && aliases[item.alias] === undefined) {
          aliases[item.alias] = col;
        }
      }
    }

    const results: ScTemplateMatch[] = [];
    const backtrack = (tripleIdx: number, row: ScAddr[], boundAliases: Map<string, ScAddr>): void => {
      if (tripleIdx === triples.length) {
        results.push({ aliases, addrs: [...row] });
        return;
      }

      const [srcSpec, connSpec, trgSpec] = triples[tripleIdx]!;
      const candidates = this.candidateConnectors(connSpec, boundAliases);

      for (const conn of candidates) {
        if (conn.src === undefined || conn.trg === undefined) continue;
        // Support undirected CommonEdge matching in both directions just like `sc-machine`.
        const orientations: Array<readonly [ScAddr, ScAddr]> = conn.type.isCommonEdge()
          ? conn.src === conn.trg
            ? [[conn.src, conn.trg]]
            : [
                [conn.src, conn.trg],
                [conn.trg, conn.src],
              ]
          : [[conn.src, conn.trg]];

        for (const [candSrc, candTrg] of orientations) {
          const nextBound = new Map(boundAliases);
          if (!this.matchSlot(srcSpec, candSrc, nextBound)) continue;
          if (!this.matchSlot(connSpec, conn.addr, nextBound)) continue;
          if (!this.matchSlot(trgSpec, candTrg, nextBound)) continue;

          row.push(candSrc, conn.addr, candTrg);
          backtrack(tripleIdx + 1, row, nextBound);
          row.length -= 3;
        }
      }
    };

    backtrack(0, [], new Map());
    return results;
  }

  /* ----------------------------------------------------- Internal Helpers */

  private allocElement(type: ScType, src?: ScAddr, trg?: ScAddr): ScAddr {
    const addr = this.nextAddr++;
    this.elements.set(addr, { addr, type, src, trg });
    return addr;
  }

  private attachSystemIdtfInternal(targetAddr: ScAddr, idtf: string, nrelSysAddr: ScAddr): void {
    const linkAddr = this.seedLink(ScType.ConstNodeLink, idtf, 'string');
    const commonArc = this.allocElement(ScType.ConstCommonArc, targetAddr, linkAddr);
    this.allocElement(ScType.ConstPermPosArc, nrelSysAddr, commonArc);
  }

  private findBySystemIdtfSync(idtf: string): ScAddr {
    // Fast lookup over live `nrel_system_identifier` triples.
    let nrelSysAddr = 0;
    for (const el of this.elements.values()) {
      if (el.type.isLink() && el.contentValue === 'nrel_system_identifier') {
        for (const arc of this.elements.values()) {
          if (arc.type.isCommonArc() && arc.trg === el.addr && arc.src !== undefined) {
            nrelSysAddr = arc.src;
            break;
          }
        }
        if (nrelSysAddr > 0) break;
      }
    }
    if (nrelSysAddr === 0) return 0;

    const matchingLinkAddrs = new Set<ScAddr>();
    for (const el of this.elements.values()) {
      if (el.type.isLink() && el.contentValue === idtf) matchingLinkAddrs.add(el.addr);
    }
    if (matchingLinkAddrs.size === 0) return 0;

    for (const commonArc of this.elements.values()) {
      if (!commonArc.type.isCommonArc() || commonArc.src === undefined || commonArc.trg === undefined) continue;
      if (!matchingLinkAddrs.has(commonArc.trg)) continue;
      for (const nrelArc of this.elements.values()) {
        if (
          nrelArc.type.isMembershipArc() &&
          nrelArc.type.isPos() &&
          nrelArc.src === nrelSysAddr &&
          nrelArc.trg === commonArc.addr
        ) {
          return commonArc.src;
        }
      }
    }
    return 0;
  }

  private candidateConnectors(spec: ScTemplateTripleItem, boundAliases: ReadonlyMap<string, ScAddr>): StoredElement[] {
    if (spec.type === 'addr') {
      const el = this.elements.get(spec.value);
      return el !== undefined && el.type.isConnector() ? [el] : [];
    }
    if (spec.type === 'alias') {
      const bound = boundAliases.get(spec.value);
      const el = bound !== undefined ? this.elements.get(bound) : undefined;
      return el !== undefined && el.type.isConnector() ? [el] : [];
    }
    const required = unwrapScTypeBits(spec.value);
    const out: StoredElement[] = [];
    for (const el of this.elements.values()) {
      if (el.type.isConnector() && matchesTemplateType(el.type.value, required)) {
        out.push(el);
      }
    }
    return out;
  }

  private matchSlot(spec: ScTemplateTripleItem, addr: ScAddr, boundAliases: Map<string, ScAddr>): boolean {
    const el = this.elements.get(addr);
    if (el === undefined) return false;

    if (spec.type === 'addr') {
      if (addr !== spec.value) return false;
    } else if (spec.type === 'alias') {
      const expected = boundAliases.get(spec.value);
      if (expected !== addr) return false;
    } else {
      const required = unwrapScTypeBits(spec.value);
      if (!matchesTemplateType(el.type.value, required)) return false;
    }

    if (spec.alias !== undefined && spec.alias.length > 0) {
      const existing = boundAliases.get(spec.alias);
      if (existing !== undefined && existing !== addr) return false;
      boundAliases.set(spec.alias, addr);
    }
    return true;
  }
}
