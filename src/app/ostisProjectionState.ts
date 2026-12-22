/*
 * Pure projection-baseline merging (C4), O1 pending-delta memoization, M3 ref-counted busy tracking,
 * and M7/M11 persistent UI draft helpers extracted from `useOstisSync.ts` / `ostisSyncLifecycle.ts`
 * so every `src/app/` module stays comfortably <= 500 LOC.
 */

import { NO_PARENT } from '../core/document.ts';
import type { ScgDocument } from '../core/model.ts';
import {
  computeSemanticDelta,
  projectDocumentSemantics,
  type ScAddr,
  type ScConnectionStatus,
  type ScMemoryDelta,
  type SemanticDocumentProjection,
  type SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import type { EditorController } from '../input/controller.ts';
import {
  countBoundElements,
  EMPTY_DELTA_SUMMARY,
  summarizeSemanticDelta,
  TEMPLATE_PRESETS,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import type { OstisBusyAction } from './ostisSyncOps.ts';

/** Single `rrel_N` argument draft stored persistently across tab switches (M7, M11, m3). */
export interface ActionArgDraft {
  readonly raw: string;
  readonly label?: string;
}

/** Active sub-tab inside `OstisPanel`. */
export type OstisSubView = 'all' | 'connection' | 'explorer' | 'actions';

/** Persistent UI drafts lifted into `useOstisSync` so tab/panel switches preserve user input (M7, M11). */
export interface OstisUiDrafts {
  readonly subView: OstisSubView;
  readonly pullMode: 'replace' | 'merge';
  readonly loadMode: 'merge' | 'replace';
  readonly queryInput: string;
  readonly templateOpen: boolean;
  readonly templateScs: string;
  readonly actionClassInput: string;
  readonly actionArgs: readonly ActionArgDraft[];
  readonly actionTimeoutSec: string;
  readonly autoApplyResult: boolean;
}

/** Builds initial UI drafts for `OstisPanel`, `OstisConnectionCard`, `OstisExplorerSection`, and `OstisActionRunner`. */
export function createInitialOstisDrafts(initialWorkspaceIdtf: string): OstisUiDrafts {
  return {
    subView: 'all',
    pullMode: 'replace',
    loadMode: 'merge',
    queryInput: '',
    templateOpen: false,
    templateScs: TEMPLATE_PRESETS[0]!.buildScs(initialWorkspaceIdtf),
    actionClassInput: '',
    actionArgs: [{ raw: '' }],
    actionTimeoutSec: '30',
    autoApplyResult: true,
  };
}

/** Creates an empty `SemanticDocumentProjection` baseline. */
export function createEmptyProjection(): SemanticDocumentProjection {
  return { elements: new Map(), canonicalIdByElementId: new Map(), busOwnerByBusId: new Map() };
}

/** Builds a baseline projection containing ONLY elements already bound to a positive `ScAddr`. */
export function extractBoundProjection(projection: SemanticDocumentProjection): SemanticDocumentProjection {
  const elements = new Map<string, SemanticElementProjection>();
  const canonicalIdByElementId = new Map<string, string>();
  for (const [id, el] of projection.elements) {
    if (el.scAddr !== undefined && el.scAddr > 0) {
      elements.set(id, el);
      canonicalIdByElementId.set(id, id);
    }
  }
  return { elements, canonicalIdByElementId, busOwnerByBusId: new Map() };
}

/** Returns a copy of `projection` with `assignedAddrs` applied without absorbing post-snapshot local edits. */
export function applyAssignedAddrsToProjection(
  projection: SemanticDocumentProjection,
  assignedAddrs: ReadonlyMap<string, ScAddr>,
): SemanticDocumentProjection {
  const elements = new Map<string, SemanticElementProjection>();
  const canonicalIdByElementId = new Map<string, string>();
  for (const [id, el] of projection.elements) {
    const assigned = assignedAddrs.get(id);
    elements.set(id, assigned !== undefined && assigned > 0 ? { ...el, scAddr: assigned } : el);
    canonicalIdByElementId.set(id, id);
  }
  return { elements, canonicalIdByElementId, busOwnerByBusId: new Map() };
}

/**
 * C4: Merges an applied remote/pulled `ScMemoryDelta` into `base` using the incoming server element's
 * fields remapped onto canonical local IDs — NEVER copying unsynced local fields from `actualCurrentProj`.
 */
export function mergeDeltaIntoProjection(
  base: SemanticDocumentProjection,
  delta: ScMemoryDelta,
  actualCurrentProj?: SemanticDocumentProjection,
  appliedDeletedIds?: readonly string[],
  knownAppliedIds?: ReadonlySet<string>,
): SemanticDocumentProjection {
  const nextElements = new Map(base.elements);
  for (const id of delta.deletedIds) nextElements.delete(id);
  if (appliedDeletedIds !== undefined) {
    for (const id of appliedDeletedIds) nextElements.delete(id);
  }

  const actualIdByAddr = new Map<ScAddr, string>();
  if (actualCurrentProj !== undefined) {
    for (const [id, el] of actualCurrentProj.elements) {
      if (el.scAddr !== undefined && el.scAddr > 0) actualIdByAddr.set(el.scAddr, id);
    }
  }
  const baseIdByAddr = new Map<ScAddr, string>();
  for (const [id, el] of nextElements) {
    if (el.scAddr !== undefined && el.scAddr > 0) baseIdByAddr.set(el.scAddr, id);
  }

  const incomingItems = [...delta.created, ...delta.updated];
  const deltaIdToResolvedId = new Map<string, string>();
  const resolvedEntries: Array<{ readonly el: SemanticElementProjection; readonly resolvedId: string }> = [];

  for (const el of incomingItems) {
    let resolvedId: string | undefined;
    if (actualCurrentProj === undefined) {
      resolvedId = el.id;
    } else if (actualCurrentProj.elements.has(el.id)) {
      resolvedId = el.id;
    } else if (el.scAddr !== undefined && el.scAddr > 0 && actualIdByAddr.has(el.scAddr)) {
      resolvedId = actualIdByAddr.get(el.scAddr);
    } else if (nextElements.has(el.id)) {
      resolvedId = el.id;
    } else if (el.scAddr !== undefined && el.scAddr > 0 && baseIdByAddr.has(el.scAddr)) {
      resolvedId = baseIdByAddr.get(el.scAddr);
    } else if (knownAppliedIds?.has(el.id) === true) {
      resolvedId = el.id;
    }
    if (resolvedId === undefined) continue;
    deltaIdToResolvedId.set(el.id, resolvedId);
    resolvedEntries.push({ el, resolvedId });
  }

  const remapRefId = (rawId: string): string => {
    if (rawId === NO_PARENT) return NO_PARENT;
    const direct = deltaIdToResolvedId.get(rawId);
    if (direct !== undefined) return direct;
    const scMatch = /^sc_(\d+)$/.exec(rawId);
    if (scMatch !== null) {
      const addr = Number(scMatch[1]);
      const byAddr = actualIdByAddr.get(addr) ?? baseIdByAddr.get(addr);
      if (byAddr !== undefined) return byAddr;
    }
    return rawId;
  };

  const removeStaleAliasForAddr = (addr: ScAddr | undefined, keepId: string): void => {
    if (addr === undefined || addr <= 0) return;
    for (const [existingId, existingEl] of nextElements) {
      if (existingId !== keepId && existingEl.scAddr === addr) nextElements.delete(existingId);
    }
  };

  const knownContourIds = new Set<string>();
  if (actualCurrentProj !== undefined) {
    for (const [id, el] of actualCurrentProj.elements) {
      if (el.kind === 'contour') knownContourIds.add(id);
    }
  }
  for (const [id, el] of nextElements) {
    if (el.kind === 'contour') knownContourIds.add(id);
  }
  for (const { el, resolvedId } of resolvedEntries) {
    if (el.kind === 'contour') knownContourIds.add(resolvedId);
  }
  const isKnownContour = (cid: string): boolean =>
    cid === NO_PARENT || actualCurrentProj === undefined || knownContourIds.has(cid);

  for (const { el, resolvedId } of resolvedEntries) {
    const effectiveAddr =
      el.scAddr ?? actualCurrentProj?.elements.get(resolvedId)?.scAddr ?? nextElements.get(resolvedId)?.scAddr;
    const rawParentId = remapRefId(el.parentId);
    const remappedParentId = rawParentId !== resolvedId && isKnownContour(rawParentId) ? rawParentId : NO_PARENT;
    const remappedMembers =
      el.memberContourIds !== undefined
        ? [
            ...new Set(
              el.memberContourIds
                .map((cid) => remapRefId(cid))
                .filter((cid) => cid !== NO_PARENT && cid !== resolvedId && isKnownContour(cid)),
            ),
          ]
        : undefined;
    const { memberContourIds: _prevMembers, ...restEl } = el;
    void _prevMembers;
    const remappedEl: SemanticElementProjection = {
      ...restEl,
      id: resolvedId,
      parentId: remappedParentId,
      ...(remappedMembers !== undefined && remappedMembers.length > 0 ? { memberContourIds: remappedMembers } : {}),
      ...(el.beginId !== undefined ? { beginId: remapRefId(el.beginId) } : {}),
      ...(el.endId !== undefined ? { endId: remapRefId(el.endId) } : {}),
      ...(effectiveAddr !== undefined && effectiveAddr > 0 ? { scAddr: effectiveAddr } : {}),
    };
    removeStaleAliasForAddr(remappedEl.scAddr, resolvedId);
    nextElements.set(resolvedId, remappedEl);
  }

  const canonicalIdByElementId = new Map<string, string>();
  for (const id of nextElements.keys()) canonicalIdByElementId.set(id, id);
  return { elements: nextElements, canonicalIdByElementId, busOwnerByBusId: new Map() };
}

/** M3: Ref-counted active operation tracker preventing overlapping ops from prematurely clearing `busyAction`. */
export class BusyActionTracker {
  private readonly stack: Array<{ readonly token: number; readonly action: OstisBusyAction }> = [];
  private nextToken = 1;

  get current(): OstisBusyAction | null {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1]!.action : null;
  }

  begin(action: OstisBusyAction, onChange: (next: OstisBusyAction | null) => void): () => void {
    const token = this.nextToken++;
    this.stack.push({ token, action });
    onChange(this.current);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const idx = this.stack.findIndex((entry) => entry.token === token);
      if (idx >= 0) this.stack.splice(idx, 1);
      onChange(this.current);
    };
  }
}

/** O1: Memoized pending-delta recomputer skipping pan/zoom/select/active-gesture frames and preserving Object.is. */
export interface PendingDeltaRecomputer {
  recompute(force?: boolean): PendingDeltaSummary;
  reset(): void;
}

/** Creates an O1-memoized pending-delta recomputer (accepting injectable `projectFn` for strict Rule 7 tests). */
export function createDeltaRecomputer(params: {
  readonly controller: EditorController;
  readonly getStatus: () => ScConnectionStatus;
  readonly getBaseline: () => SemanticDocumentProjection;
  readonly onBoundCountChange: (count: number) => void;
  readonly onSummaryChange: (summary: PendingDeltaSummary) => void;
  readonly projectFn?: (doc: ScgDocument) => SemanticDocumentProjection;
}): PendingDeltaRecomputer {
  const projectFn = params.projectFn ?? projectDocumentSemantics;
  let lastDoc: ScgDocument | null = null;
  let lastRevision = -1;
  let lastBaseline: SemanticDocumentProjection | null = null;
  let lastStatus: ScConnectionStatus | null = null;
  let lastBoundCount = -1;
  let lastSummary: PendingDeltaSummary = EMPTY_DELTA_SUMMARY;

  const commitSummary = (next: PendingDeltaSummary): PendingDeltaSummary => {
    if (
      next.created === lastSummary.created &&
      next.updated === lastSummary.updated &&
      next.deleted === lastSummary.deleted
    ) {
      return lastSummary;
    }
    lastSummary = next;
    params.onSummaryChange(next);
    return next;
  };

  return {
    recompute(force = false): PendingDeltaSummary {
      if (!force && params.controller.getGesture() !== null) return lastSummary;

      const doc = params.controller.getDocument();
      const revision = params.controller.getRevision();
      const baseline = params.getBaseline();
      const curStatus = params.getStatus();
      const docChanged = doc !== lastDoc || revision !== lastRevision;

      if (!force && !docChanged && baseline === lastBaseline && curStatus === lastStatus) {
        return lastSummary;
      }

      if (docChanged || lastBoundCount < 0) {
        const nextBound = countBoundElements(params.controller);
        if (nextBound !== lastBoundCount) {
          lastBoundCount = nextBound;
          params.onBoundCountChange(nextBound);
        }
      }

      lastDoc = doc;
      lastRevision = revision;
      lastBaseline = baseline;
      lastStatus = curStatus;

      if (curStatus !== 'connected') {
        return commitSummary(EMPTY_DELTA_SUMMARY);
      }

      const current = projectFn(doc);
      const delta = computeSemanticDelta(baseline, current, { ignoreScAddr: true });
      return commitSummary(summarizeSemanticDelta(delta));
    },
    reset(): void {
      lastDoc = null;
      lastRevision = -1;
      lastBaseline = null;
      lastStatus = null;
      lastBoundCount = -1;
      lastSummary = EMPTY_DELTA_SUMMARY;
    },
  };
}
