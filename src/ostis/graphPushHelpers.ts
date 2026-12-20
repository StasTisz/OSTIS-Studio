/*
 * Pure planning helpers and topological batch builder for `GraphPusher`.
 * Computes desired contour/workspace memberships (including `memberContourIds` for visual clones
 * and endpoints of pairs inside contours), transitive erase+recreate closures, and topological
 * `create_elements` batches guaranteeing `ref < currentIndex`.
 * Pure ES2023 without DOM, Node, or external dependencies.
 */

import { NO_PARENT } from '../core/document.ts';
import { topoSort } from '../core/graph.ts';
import type {
  ScAddr,
  ScMemoryPushOptions,
  SemanticDocumentProjection,
  SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import { CONTOUR_SC_TYPE, isValidNodeScType, isValidPairScType, ScType, syncNodeLinkBit } from '../core/types.ts';
import type { AuxAddrLedger, ReusedKeynodeRecord } from './auxAddrLedger.ts';
import type {
  ScConnectorEndpointRef,
  ScConstructionItem,
  ScRpcCallOptions,
  ScSetLinkContentItem,
  ScTemplateInput,
  ScTemplateMatch,
  ScTemplateParams,
} from './types.ts';

/** Narrow protocol surface consumed by `GraphPusher` (implemented by `ScProtocolClient`). */
export interface ScGraphPushPort {
  checkElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<ScType[]>;
  createElements(items: readonly ScConstructionItem[], options?: ScRpcCallOptions): Promise<ScAddr[]>;
  deleteElements(addrs: readonly ScAddr[], options?: ScRpcCallOptions): Promise<boolean>;
  setLinkContents(items: readonly ScSetLinkContentItem[], options?: ScRpcCallOptions): Promise<boolean[]>;
  searchByTemplate(
    template: ScTemplateInput,
    params?: ScTemplateParams,
    options?: ScRpcCallOptions,
  ): Promise<ScTemplateMatch[]>;
}

/** Concrete connector created during a `GraphPusher` batch, used for exact `EchoSuppressor` signatures. */
export interface CreatedConnectorMutation {
  readonly connectorAddr: ScAddr;
  readonly srcAddr: ScAddr;
  readonly trgAddr: ScAddr;
  readonly scType: number;
}

/** Optional mutation telemetry hook used by Phase 2.3 `EchoSuppressor`. */
export interface PushMutationCallback {
  onCreatedAddrs?(addrs: readonly ScAddr[]): void;
  onCreatedConnectors?(connectors: readonly CreatedConnectorMutation[]): void;
  onDeletedAddrs?(addrs: readonly ScAddr[]): void;
  onUpdatedLinkAddrs?(addrs: readonly ScAddr[]): void;
}

/** Options controlling `GraphPusher.pushProjection` and `GraphPusher.pushDelta`. */
export interface GraphPushOptions extends ScMemoryPushOptions, ScRpcCallOptions {
  /** Optional previous synced projection to avoid extra `AFA` checks on unchanged pair endpoints. */
  readonly previousProjection?: SemanticDocumentProjection;
  /** Optional fallback `elementId -> ScAddr` map for deleted elements not in `previousProjection`. */
  readonly knownAddrsById?: ReadonlyMap<string, ScAddr>;
  /** Optional mutation telemetry hook for live echo suppression (Phase 2.3). */
  readonly mutationHook?: PushMutationCallback;
}

/** True when a projected element must be created/stored as an `sc-link` in `sc-memory`. */
export function isLinkProjection(el: SemanticElementProjection): boolean {
  return (
    el.kind === 'node' && (ScType.from(el.scType).isLink() || (el.content !== undefined && el.content.kind !== 'empty'))
  );
}

/**
 * Normalizes and validates an element's OSTIS 0.10 `ScType` bitmask before pushing to `sc-server`.
 * Returns `null` (and appends a warning) when the bitmask is structurally invalid.
 */
export function normalizePushScType(el: SemanticElementProjection, warnings: string[]): number | null {
  if (el.kind === 'contour') {
    return CONTOUR_SC_TYPE;
  }

  if (el.kind === 'pair') {
    if (!isValidPairScType(el.scType)) {
      warnings.push(`Element "${el.id}": invalid pair ScType 0x${el.scType.toString(16)}, skipped`);
      return null;
    }
    return el.scType;
  }

  if (!isValidNodeScType(el.scType)) {
    warnings.push(`Element "${el.id}": invalid node ScType 0x${el.scType.toString(16)}, skipped`);
    return null;
  }

  if (isLinkProjection(el)) {
    const normalized = syncNodeLinkBit(el.scType, true, true);
    if (normalized !== el.scType && !ScType.from(el.scType).isLink()) {
      warnings.push(
        `Element "${el.id}": coerced node type 0x${el.scType.toString(16)} to link type 0x${normalized.toString(16)}`,
      );
    }
    return normalized;
  }

  return syncNodeLinkBit(el.scType, false, false);
}

/**
 * Computes the complete desired `contourId -> Set<memberId>` and `memberId -> Set<contourId>` maps.
 * Honors `parentId`, `memberContourIds` (for `visualAliasOfId` clones inside contours), and
 * recursively ensures endpoints of every pair inside a contour are also members of that contour.
 */
export function computeDesiredContourMemberships(elements: ReadonlyMap<string, SemanticElementProjection>): {
  readonly contoursByMember: Map<string, Set<string>>;
  readonly membersByContour: Map<string, Set<string>>;
} {
  const contourIds = new Set<string>();
  for (const el of elements.values()) {
    if (el.kind === 'contour') contourIds.add(el.id);
  }

  const contoursByMember = new Map<string, Set<string>>();
  const membersByContour = new Map<string, Set<string>>();

  const addPair = (contourId: string, memberId: string): boolean => {
    if (contourId === memberId || !contourIds.has(contourId) || !elements.has(memberId)) return false;
    let members = membersByContour.get(contourId);
    if (members === undefined) {
      members = new Set<string>();
      membersByContour.set(contourId, members);
    }
    if (members.has(memberId)) return false;
    members.add(memberId);

    let contours = contoursByMember.get(memberId);
    if (contours === undefined) {
      contours = new Set<string>();
      contoursByMember.set(memberId, contours);
    }
    contours.add(contourId);
    return true;
  };

  for (const el of elements.values()) {
    if (el.parentId !== NO_PARENT) {
      addPair(el.parentId, el.id);
    }
    if (el.memberContourIds !== undefined) {
      for (const cid of el.memberContourIds) {
        if (cid !== NO_PARENT) addPair(cid, el.id);
      }
    }
  }

  // Fixed-point closure: every pair inside a contour requires both of its endpoints in that contour.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [contourId, members] of membersByContour) {
      for (const memberId of [...members]) {
        const member = elements.get(memberId);
        if (member?.kind !== 'pair') continue;
        if (member.beginId !== undefined && addPair(contourId, member.beginId)) changed = true;
        if (member.endId !== undefined && addPair(contourId, member.endId)) changed = true;
      }
    }
  }

  return { contoursByMember, membersByContour };
}

/**
 * Computes the transitive closure of surviving pairs that must be recreated whenever any element
 * in `seedIds` is erased and recreated (because `sc-memory` cascades erasing incident connectors).
 */
export function collectRecreateClosure(
  seedIds: ReadonlySet<string>,
  elements: ReadonlyMap<string, SemanticElementProjection>,
  deletedIds: ReadonlySet<string>,
): Set<string> {
  const result = new Set<string>();
  for (const id of seedIds) {
    if (!deletedIds.has(id) && elements.has(id)) {
      result.add(id);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const el of elements.values()) {
      if (el.kind !== 'pair' || deletedIds.has(el.id) || result.has(el.id)) continue;
      if ((el.beginId !== undefined && result.has(el.beginId)) || (el.endId !== undefined && result.has(el.endId))) {
        result.add(el.id);
        changed = true;
      }
    }
  }

  return result;
}

/**
 * Finds surviving elements whose desired contour membership set differs from what `ledger`
 * currently tracks (or whose contour is being recreated), covering new/moved/deleted pairs
 * and multi-hop pair-on-pair endpoint closures during incremental `pushDelta`.
 */
export function collectContourMembershipDiffIds(
  elements: ReadonlyMap<string, SemanticElementProjection>,
  deletedIdSet: ReadonlySet<string>,
  desiredContoursByMember: ReadonlyMap<string, ReadonlySet<string>>,
  ledger: AuxAddrLedger,
  recreateIds: ReadonlySet<string>,
): string[] {
  const diffIds: string[] = [];
  for (const id of elements.keys()) {
    if (deletedIdSet.has(id)) continue;
    const desired = desiredContoursByMember.get(id);
    const tracked = ledger.getContourMembershipsForMember(id);
    const desiredSize = desired?.size ?? 0;
    if (desiredSize !== tracked.size) {
      diffIds.push(id);
      continue;
    }
    if (desired !== undefined) {
      for (const cid of desired) {
        if (!tracked.has(cid) || recreateIds.has(cid)) {
          diffIds.push(id);
          break;
        }
      }
    }
  }
  return diffIds;
}

/**
 * Orders elements to create so `create_elements` strictly obeys `ref < currentIndex`:
 * contours -> nodes/links -> pairs sorted via `topoSort` (handles arbitrary pair-on-pair chains).
 */
export function orderCreationsTopologically(
  items: readonly SemanticElementProjection[],
  warnings: string[],
): SemanticElementProjection[] {
  const contours: SemanticElementProjection[] = [];
  const nodes: SemanticElementProjection[] = [];
  const pairs: SemanticElementProjection[] = [];

  for (const el of items) {
    if (el.kind === 'contour') contours.push(el);
    else if (el.kind === 'node') nodes.push(el);
    else pairs.push(el);
  }

  const pairById = new Map<string, SemanticElementProjection>(pairs.map((p) => [p.id, p]));
  const pairIds = pairs.map((p) => p.id);
  const { ordered, cyclic } = topoSort(pairIds, (id) => {
    const p = pairById.get(id)!;
    const deps: string[] = [];
    if (p.beginId !== undefined && pairById.has(p.beginId)) deps.push(p.beginId);
    if (p.endId !== undefined && pairById.has(p.endId)) deps.push(p.endId);
    return deps;
  });

  for (const cycId of cyclic) {
    warnings.push(`Skipped pair "${cycId}" involved in a cyclic pair-on-pair endpoint dependency`);
  }

  const orderedPairs = ordered.map((id) => pairById.get(id)!);
  return [...contours, ...nodes, ...orderedPairs];
}

/** Tagged auxiliary batch entry recorded in `ScCreateBatchBuilder` for post-RPC ledger staging. */
export type StagedBatchBinding =
  | { readonly kind: 'element'; readonly elementId: string; readonly refIndex: number }
  | {
      readonly kind: 'contourArc';
      readonly contourId: string;
      readonly memberId: string;
      readonly arcRef: number;
      readonly contourRef: ScConnectorEndpointRef;
      readonly memberRef: ScConnectorEndpointRef;
    }
  | {
      readonly kind: 'workspaceArc';
      readonly workspaceIdtf: string;
      readonly workspaceAddr: ScAddr;
      readonly memberId: string;
      readonly arcRef: number;
      readonly memberRef: ScConnectorEndpointRef;
    }
  | {
      readonly kind: 'mainIdtf';
      readonly elementId: string;
      readonly lang: string;
      readonly text: string;
      readonly linkRef: number;
      readonly commonArcRef: number;
      readonly nrelArcRef: number;
      readonly langArcRef: number;
    }
  | {
      readonly kind: 'systemIdtf';
      readonly elementId: string;
      readonly idtf: string;
      readonly linkRef: number;
      readonly commonArcRef: number;
      readonly nrelArcRef: number;
    }
  | {
      readonly kind: 'format';
      readonly elementId: string;
      readonly formatIdtf: string;
      readonly commonArcRef: number;
      readonly nrelArcRef: number;
    };

/** Helper building a single topologically valid `create_elements` payload with ref tracking. */
export class ScCreateBatchBuilder {
  readonly items: ScConstructionItem[] = [];
  readonly bindings: StagedBatchBinding[] = [];
  private readonly refByElementId = new Map<string, number>();

  /** Appends an item and returns its 0-based batch index. */
  pushItem(item: ScConstructionItem): number {
    const idx = this.items.length;
    this.items.push(item);
    return idx;
  }

  /** Appends a canonical SCg element creation item and registers its `elementId -> refIndex`. */
  pushElement(elementId: string, item: ScConstructionItem): number {
    const refIndex = this.pushItem(item);
    this.refByElementId.set(elementId, refIndex);
    this.bindings.push({ kind: 'element', elementId, refIndex });
    return refIndex;
  }

  /** Resolves an element id to a valid `{ type: 'ref' }` (if created earlier in this batch) or `{ type: 'addr' }`. */
  resolveEndpoint(elementId: string, knownAddrById: ReadonlyMap<string, ScAddr>): ScConnectorEndpointRef | undefined {
    const refIndex = this.refByElementId.get(elementId);
    if (refIndex !== undefined) {
      return { type: 'ref', value: refIndex };
    }
    const addr = knownAddrById.get(elementId);
    if (addr !== undefined && addr > 0) {
      return { type: 'addr', value: addr };
    }
    return undefined;
  }

  /** Resolves a `ScConnectorEndpointRef` to its concrete `ScAddr` after `create_elements` returns. */
  static resolveRefToAddr(ref: ScConnectorEndpointRef, createdAddrs: readonly ScAddr[]): ScAddr {
    return ref.type === 'addr' ? ref.value : (createdAddrs[ref.value] ?? 0);
  }
}

/** Staged ledger mutations committed only after the corresponding `GraphPusher` RPCs succeed. */
export interface PendingLedgerState {
  readonly bindings: StagedBatchBinding[];
  readonly reusedKeynodes: Array<{ readonly elementId: string; readonly record: ReusedKeynodeRecord }>;
  readonly updatedMainIdtfs: Array<{ readonly elementId: string; readonly lang: string; readonly text: string }>;
  readonly removedContourArcs: Array<{ readonly contourId: string; readonly memberId: string }>;
  readonly removedWorkspaceArcs: Array<{ readonly workspaceIdtf: string; readonly memberId: string }>;
  readonly removedMainIdtfs: Array<{ readonly elementId: string; readonly lang: string }>;
  readonly removedSharedMainIdtfs: Array<{ readonly elementId: string; readonly lang: string }>;
  readonly removedSystemIdtfs: string[];
  readonly removedFormats: string[];
  readonly invalidatedSystemIdtfs: string[];
}

/** Commits auxiliary deletions immediately after `deleteElements(staleAux)` succeeds on server. */
export function commitRemovedAuxFromLedger(ledger: AuxAddrLedger, pending: PendingLedgerState): void {
  for (const { contourId, memberId } of pending.removedContourArcs) {
    ledger.deleteContourMembershipArc(contourId, memberId);
  }
  for (const { workspaceIdtf, memberId } of pending.removedWorkspaceArcs) {
    ledger.deleteWorkspaceMembershipArc(workspaceIdtf, memberId);
  }
  for (const { elementId, lang } of pending.removedMainIdtfs) {
    ledger.deleteMainIdtfRecord(elementId, lang);
  }
  for (const { elementId, lang } of pending.removedSharedMainIdtfs) {
    ledger.deleteSharedMainIdtfRecord(elementId, lang);
  }
  for (const elementId of pending.removedSystemIdtfs) {
    ledger.deleteSystemIdtfRecord(elementId);
  }
  for (const elementId of pending.removedFormats) {
    ledger.deleteFormatRecord(elementId);
  }
}

/** Commits freshly created bindings and in-place `mainIdtf` text updates into `ledger`. */
export function commitStagedPushLedger(
  ledger: AuxAddrLedger,
  pending: PendingLedgerState,
  createdAddrs: readonly ScAddr[],
  assignedAddrs: Map<string, ScAddr>,
): void {
  commitRemovedAuxFromLedger(ledger, pending);
  for (const { elementId, record } of pending.reusedKeynodes) {
    ledger.unmarkElementErased(elementId, record.addr);
    ledger.setReusedKeynode(elementId, record);
    // Non-owning record (`linkAddr: 0`): prevents duplicate `nrel_system_identifier` on re-push without deleting KB idtf.
    ledger.setSystemIdtfRecord(elementId, { idtf: record.idtf, linkAddr: 0, commonArcAddr: 0, nrelArcAddr: 0 });
  }
  for (const { elementId, lang, text } of pending.updatedMainIdtfs) {
    const prev = ledger.getMainIdtfRecord(elementId, lang);
    if (prev !== undefined) ledger.setMainIdtfRecord(elementId, lang, { ...prev, text });
  }

  for (const binding of pending.bindings) {
    if (binding.kind === 'element') {
      const addr = createdAddrs[binding.refIndex] ?? 0;
      if (addr > 0) {
        ledger.unmarkErased(addr);
        ledger.unmarkElementErased(binding.elementId, addr);
        assignedAddrs.set(binding.elementId, addr);
      }
      continue;
    }
    if (binding.kind === 'contourArc') {
      const arcAddr = createdAddrs[binding.arcRef] ?? 0;
      const contourAddr = ScCreateBatchBuilder.resolveRefToAddr(binding.contourRef, createdAddrs);
      const memberAddr = ScCreateBatchBuilder.resolveRefToAddr(binding.memberRef, createdAddrs);
      if (arcAddr > 0 && contourAddr > 0 && memberAddr > 0) {
        ledger.setContourMembershipArc(binding.contourId, binding.memberId, { arcAddr, contourAddr, memberAddr });
      }
      continue;
    }
    if (binding.kind === 'workspaceArc') {
      const arcAddr = createdAddrs[binding.arcRef] ?? 0;
      const memberAddr = ScCreateBatchBuilder.resolveRefToAddr(binding.memberRef, createdAddrs);
      if (arcAddr > 0 && memberAddr > 0) {
        ledger.setWorkspaceMembershipArc(binding.workspaceIdtf, binding.memberId, {
          arcAddr,
          contourAddr: binding.workspaceAddr,
          memberAddr,
        });
      }
      continue;
    }
    if (binding.kind === 'mainIdtf') {
      const linkAddr = createdAddrs[binding.linkRef] ?? 0;
      const commonArcAddr = createdAddrs[binding.commonArcRef] ?? 0;
      const nrelArcAddr = createdAddrs[binding.nrelArcRef] ?? 0;
      const langArcAddr = createdAddrs[binding.langArcRef] ?? 0;
      if (linkAddr > 0 && commonArcAddr > 0 && nrelArcAddr > 0) {
        ledger.setMainIdtfRecord(binding.elementId, binding.lang, {
          linkAddr,
          commonArcAddr,
          nrelArcAddr,
          langArcAddr,
          text: binding.text,
        });
      }
      continue;
    }
    if (binding.kind === 'systemIdtf') {
      const linkAddr = createdAddrs[binding.linkRef] ?? 0;
      const commonArcAddr = createdAddrs[binding.commonArcRef] ?? 0;
      const nrelArcAddr = createdAddrs[binding.nrelArcRef] ?? 0;
      if (linkAddr > 0 && commonArcAddr > 0 && nrelArcAddr > 0) {
        ledger.setSystemIdtfRecord(binding.elementId, { idtf: binding.idtf, linkAddr, commonArcAddr, nrelArcAddr });
      }
      continue;
    }
    if (binding.kind === 'format') {
      const commonArcAddr = createdAddrs[binding.commonArcRef] ?? 0;
      const nrelArcAddr = createdAddrs[binding.nrelArcRef] ?? 0;
      if (commonArcAddr > 0 && nrelArcAddr > 0) {
        ledger.setFormatRecord(binding.elementId, { formatIdtf: binding.formatIdtf, commonArcAddr, nrelArcAddr });
      }
    }
  }
}
