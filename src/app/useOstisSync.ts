/*
 * React hook coordinating `EditorController` <-> `OstisSyncEngine`:
 * - Manual Push/Pull by default (`+N ~M -K` pending delta) + optional Live Auto-Sync debounce.
 * - Pauses incoming `ScEvent` deltas while an interactive pointer gesture is active.
 * - Applies remote/pulled deltas via `computeIncrementalLayout` without polluting Undo history.
 * - Handles `pagehide` and unmount cleanup with zero leaked timers, listeners, or subscriptions.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_WORKSPACE_IDTF,
  projectDocumentSemantics,
  type ScConnectionStatus,
  type ScMemoryDelta,
  type ScSyncMode,
  type SemanticDocumentProjection,
} from '../core/ostisBoundary.ts';
import type { EditorController } from '../input/controller.ts';
import {
  isValidWireSystemIdtf,
  type OstisScheduler,
  type OstisSyncEngine,
  type OstisSyncEngineOptions,
  type OstisTimerHandle,
  type PullResult,
  type WebSocketFactory,
} from '../ostis/index.ts';
import { DEFAULT_OSTIS_WS_URL } from './browserWebSocket.ts';
import {
  applyExternalDeltaWithLayout,
  applyPulledResultToController,
  countBoundElements,
  EMPTY_DELTA_SUMMARY,
  readStoredString,
  resolveEffectiveWorkspaceIdtf,
  writeStoredString,
  type OstisErrorHint,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import {
  BusyActionTracker,
  createDeltaRecomputer,
  createEmptyProjection,
  createInitialOstisDrafts,
  mergeDeltaIntoProjection,
  type OstisUiDrafts,
  type PendingDeltaRecomputer,
} from './ostisProjectionState.ts';
import { useOstisPushOperation, type MidPushRemoteDeltaRecord } from './ostisPushOp.ts';
import { useOstisConnectionActions, useOstisEngineLifecycle } from './ostisSyncLifecycle.ts';
import {
  useOstisKbOperations,
  type CommitPulledOptions,
  type OstisBusyAction,
  type OstisSyncController,
  type UseOstisSyncOptions,
} from './ostisSyncOps.ts';

export type {
  OstisBusyAction,
  OstisSyncController,
  TemplateSearchSummary,
  UseOstisSyncOptions,
} from './ostisSyncOps.ts';

const STORAGE_URL_KEY = 'ostisStudio.scServerUrl';
const STORAGE_WS_KEY = 'ostisStudio.scWorkspaceIdtf';
const LIVE_PUSH_DEBOUNCE_MS = 450;

/** React hook binding `OstisSyncEngine` to `EditorController` with Manual/Live sync, Explorer, and Actions. */
export function useOstisSync(
  controller: EditorController,
  showToast: (message: string) => void,
  options?: UseOstisSyncOptions,
): OstisSyncController {
  const [endpointUrl, setEndpointUrlState] = useState<string>(
    () => options?.initialEndpointUrl ?? readStoredString(STORAGE_URL_KEY, DEFAULT_OSTIS_WS_URL),
  );
  const [workspaceIdtf, setWorkspaceIdtfState] = useState<string>(
    () => options?.initialWorkspaceIdtf ?? readStoredString(STORAGE_WS_KEY, DEFAULT_WORKSPACE_IDTF),
  );
  const [status, setStatus] = useState<ScConnectionStatus>('disconnected');
  const [syncMode, setSyncModeState] = useState<ScSyncMode>('manual');
  const [pendingDelta, setPendingDelta] = useState<PendingDeltaSummary>(EMPTY_DELTA_SUMMARY);
  const [boundCount, setBoundCount] = useState<number>(() => countBoundElements(controller));
  const [busyAction, setBusyAction] = useState<OstisBusyAction | null>(null);
  const [lastError, setLastError] = useState<OstisErrorHint | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [drafts, setDrafts] = useState<OstisUiDrafts>(() => createInitialOstisDrafts(workspaceIdtf));

  const engineRef = useRef<OstisSyncEngine | null>(null);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);
  const connectSeqRef = useRef(0);
  const lastDocRef = useRef(controller.getDocument());
  const statusRef = useRef<ScConnectionStatus>('disconnected');
  const syncModeRef = useRef<ScSyncMode>('manual');
  const endpointUrlRef = useRef(endpointUrl);
  const workspaceIdtfRef = useRef(workspaceIdtf);
  const showToastRef = useRef(showToast);
  const lastSyncedProjectionRef = useRef<SemanticDocumentProjection>(createEmptyProjection());
  const deferredDeltasRef = useRef<ScMemoryDelta[]>([]);
  const midPushRemoteDeltasRef = useRef<MidPushRemoteDeltaRecord[]>([]);
  const applyingRemoteDepthRef = useRef(0);
  const pushingRef = useRef(false);
  const pullInFlightCountRef = useRef(0);
  const livePushTimerRef = useRef<OstisTimerHandle | null>(null);
  const busyTrackerRef = useRef<BusyActionTracker>(new BusyActionTracker());
  const wsFactoryRef = useRef<WebSocketFactory | undefined>(options?.webSocketFactory);
  const schedulerRef = useRef<OstisScheduler | undefined>(options?.scheduler);
  const establishMarkerRef = useRef<boolean | undefined>(options?.establishSessionMarker);
  const transportOptionsRef = useRef<OstisSyncEngineOptions['transportOptions']>(options?.transportOptions);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const runWithRemoteGuard = useCallback(<T>(fn: () => T): T => {
    applyingRemoteDepthRef.current++;
    try {
      return fn();
    } finally {
      applyingRemoteDepthRef.current = Math.max(0, applyingRemoteDepthRef.current - 1);
    }
  }, []);

  const beginBusy = useCallback((action: OstisBusyAction): (() => void) => {
    return busyTrackerRef.current.begin(action, (next) => {
      if (mountedRef.current) setBusyAction(next);
    });
  }, []);

  const updateDrafts = useCallback(
    (updater: Partial<OstisUiDrafts> | ((prev: OstisUiDrafts) => OstisUiDrafts)): void => {
      setDrafts((prev) => (typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }));
    },
    [],
  );

  const clearQueryInputDraft = useCallback((): void => {
    setDrafts((prev) => (prev.queryInput.length === 0 ? prev : { ...prev, queryInput: '' }));
  }, []);

  // m4: Route live debounce timer through injected scheduler when provided.
  const clearLivePushTimer = useCallback((): void => {
    if (livePushTimerRef.current !== null) {
      if (schedulerRef.current !== undefined) {
        schedulerRef.current.clearTimeout(livePushTimerRef.current);
      } else {
        clearTimeout(livePushTimerRef.current as ReturnType<typeof setTimeout>);
      }
      livePushTimerRef.current = null;
    }
  }, []);

  // O1: Memoized pending-delta recomputer (0 projections on pan/zoom/select/active-gesture).
  const deltaRecomputerRef = useRef<PendingDeltaRecomputer | null>(null);
  const recomputePendingDelta = useCallback(
    (force = false): PendingDeltaSummary => {
      if (deltaRecomputerRef.current === null) {
        deltaRecomputerRef.current = createDeltaRecomputer({
          controller,
          getStatus: () => statusRef.current,
          getBaseline: () => lastSyncedProjectionRef.current,
          onBoundCountChange: (count) => {
            if (mountedRef.current) setBoundCount(count);
          },
          onSummaryChange: (summary) => {
            if (mountedRef.current) setPendingDelta(summary);
          },
        });
      }
      return deltaRecomputerRef.current.recompute(force);
    },
    [controller],
  );

  const applyIncomingDeltaNow = useCallback(
    (delta: ScMemoryDelta): void => {
      runWithRemoteGuard(() => {
        const applied = applyExternalDeltaWithLayout(controller, delta, false);
        const currentProj = projectDocumentSemantics(controller.getDocument());
        const appliedIds = new Set<string>([...applied.createdIds, ...applied.updatedIds]);
        lastSyncedProjectionRef.current = mergeDeltaIntoProjection(
          lastSyncedProjectionRef.current,
          delta,
          currentProj,
          applied.deletedIds,
          appliedIds,
        );
        if (pushingRef.current) {
          midPushRemoteDeltasRef.current.push({ delta, deletedIds: applied.deletedIds, appliedIds });
        }
        if (applied.historyReset) {
          showToastRef.current('История отмены сброшена из-за внешнего изменения в базе знаний');
        }
      });
      recomputePendingDelta(true);
    },
    [controller, recomputePendingDelta, runWithRemoteGuard],
  );

  const flushDeferredDeltas = useCallback((): void => {
    if (controller.getGesture() !== null || deferredDeltasRef.current.length === 0) return;
    const batch = deferredDeltasRef.current.splice(0, deferredDeltasRef.current.length);
    for (const delta of batch) applyIncomingDeltaNow(delta);
  }, [applyIncomingDeltaNow, controller]);

  const commitPulledResult = useCallback(
    (result: PullResult, mode: 'merge' | 'replace', toastLabel: string, commitOpts?: CommitPulledOptions): void => {
      clearLivePushTimer();
      // C7: Discard stale pre-replace deferred deltas so they can never pollute the freshly loaded document.
      if (mode === 'replace') deferredDeltasRef.current.length = 0;

      runWithRemoteGuard(() => {
        const applied = applyPulledResultToController(controller, result, mode);
        lastDocRef.current = controller.getDocument();
        const currentProj = projectDocumentSemantics(controller.getDocument());
        const appliedIds = new Set<string>([...applied.createdIds, ...applied.updatedIds]);
        lastSyncedProjectionRef.current =
          mode === 'replace'
            ? currentProj
            : mergeDeltaIntoProjection(
                lastSyncedProjectionRef.current,
                result.delta,
                currentProj,
                applied.deletedIds,
                appliedIds,
              );

        // C5 + O2 + C8: Never pass unsynced `currentProj` to `engine.trackProjection` on merge.
        // Only reconcile engine tracking on `'replace'` or explicit manual apply of an untracked action result.
        const engine = engineRef.current;
        if (engine !== null && statusRef.current === 'connected') {
          if (mode === 'replace') {
            void engine
              .trackProjection(
                lastSyncedProjectionRef.current,
                commitOpts?.clearExtraOnReplace
                  ? {
                      clearExtraWatchedStructures: true,
                      ...(commitOpts.keepExtraStructureAddr !== undefined
                        ? { keepExtraStructureAddr: commitOpts.keepExtraStructureAddr }
                        : {}),
                    }
                  : undefined,
              )
              .catch(() => undefined);
          } else if (commitOpts?.syncEngineTrack === true) {
            void engine.trackProjection(lastSyncedProjectionRef.current).catch(() => undefined);
          }
        }
        if (mountedRef.current) setLastSyncedAt(Date.now());
        const warnSuffix = result.truncated ? ' (показана часть из-за лимита)' : '';
        if (applied.historyReset) {
          showToastRef.current(`${toastLabel} — история отмены обновлена${warnSuffix}`);
        } else {
          showToastRef.current(
            `${toastLabel}: +${applied.createdCount}${applied.updatedCount > 0 ? `, ~${applied.updatedCount}` : ''}${warnSuffix}`,
          );
        }
      });
      recomputePendingDelta(true);
    },
    [clearLivePushTimer, controller, recomputePendingDelta, runWithRemoteGuard],
  );

  const kbOps = useOstisKbOperations({
    engineRef,
    mountedRef,
    sessionEpochRef,
    statusRef,
    endpointUrlRef,
    workspaceIdtfRef,
    showToastRef,
    pushingRef,
    pullInFlightCountRef,
    clearLivePushTimer,
    beginBusy,
    setLastError,
    clearQueryInputDraft,
    commitPulledResult,
  });
  const resetExplorerRef = useRef(kbOps.resetExplorerState);
  resetExplorerRef.current = kbOps.resetExplorerState;

  const pushNowRef = useRef<() => Promise<boolean>>(async () => false);
  const scheduleLivePushIfNeeded = useCallback(
    (precomputed?: PendingDeltaSummary): void => {
      if (
        syncModeRef.current !== 'live' ||
        statusRef.current !== 'connected' ||
        applyingRemoteDepthRef.current > 0 ||
        pushingRef.current ||
        pullInFlightCountRef.current > 0 ||
        controller.getGesture() !== null
      ) {
        return;
      }
      const summary = precomputed ?? recomputePendingDelta();
      if (summary.total === 0) return;
      clearLivePushTimer();
      const cb = (): void => {
        livePushTimerRef.current = null;
        if (
          mountedRef.current &&
          syncModeRef.current === 'live' &&
          statusRef.current === 'connected' &&
          pullInFlightCountRef.current === 0
        ) {
          void pushNowRef.current();
        }
      };
      livePushTimerRef.current =
        schedulerRef.current !== undefined
          ? schedulerRef.current.setTimeout(cb, LIVE_PUSH_DEBOUNCE_MS)
          : (setTimeout(cb, LIVE_PUSH_DEBOUNCE_MS) as unknown as OstisTimerHandle);
    },
    [clearLivePushTimer, controller, recomputePendingDelta],
  );

  const pushNow = useOstisPushOperation({
    controller,
    engineRef,
    mountedRef,
    sessionEpochRef,
    statusRef,
    syncModeRef,
    endpointUrlRef,
    workspaceIdtfRef,
    showToastRef,
    lastSyncedProjectionRef,
    midPushRemoteDeltasRef,
    pushingRef,
    pullInFlightCountRef,
    runWithRemoteGuard,
    clearLivePushTimer,
    recomputePendingDelta,
    scheduleLivePushIfNeeded,
    beginBusy,
    setLastError,
    setLastSyncedAt,
  });
  pushNowRef.current = pushNow;

  useOstisEngineLifecycle({
    controller,
    engineRef,
    mountedRef,
    sessionEpochRef,
    connectSeqRef,
    lastDocRef,
    statusRef,
    syncModeRef,
    endpointUrlRef,
    workspaceIdtfRef,
    showToastRef,
    lastSyncedProjectionRef,
    deferredDeltasRef,
    applyingRemoteDepthRef,
    wsFactoryRef,
    schedulerRef,
    establishMarkerRef,
    transportOptionsRef,
    resetExplorerRef,
    runWithRemoteGuard,
    clearLivePushTimer,
    applyIncomingDeltaNow,
    flushDeferredDeltas,
    recomputePendingDelta,
    scheduleLivePushIfNeeded,
    setStatus,
    setSyncModeState,
    setPendingDelta,
    setBoundCount,
    setLastError,
    setLastSyncedAt,
  });

  const setEndpointUrl = useCallback((url: string): void => {
    endpointUrlRef.current = url;
    setEndpointUrlState(url);
    writeStoredString(STORAGE_URL_KEY, url.trim());
  }, []);

  const setWorkspaceIdtf = useCallback((idtf: string): void => {
    workspaceIdtfRef.current = idtf;
    setWorkspaceIdtfState(idtf);
    const trimmed = idtf.trim();
    if (trimmed.length === 0 || isValidWireSystemIdtf(trimmed)) {
      const effective = resolveEffectiveWorkspaceIdtf(trimmed);
      writeStoredString(STORAGE_WS_KEY, effective);
      try {
        engineRef.current?.setWorkspaceIdtf(effective);
      } catch {
        // Keep input editable; validation surfaces inline and on connect/push/pull.
      }
    }
  }, []);

  const setSyncMode = useCallback(
    (mode: ScSyncMode): void => {
      syncModeRef.current = mode;
      setSyncModeState(mode);
      if (mode === 'manual') clearLivePushTimer();
      else scheduleLivePushIfNeeded();
    },
    [clearLivePushTimer, scheduleLivePushIfNeeded],
  );

  const { connect, disconnect } = useOstisConnectionActions({
    controller,
    engineRef,
    mountedRef,
    sessionEpochRef,
    connectSeqRef,
    lastDocRef,
    statusRef,
    endpointUrlRef,
    workspaceIdtfRef,
    showToastRef,
    lastSyncedProjectionRef,
    deferredDeltasRef,
    resetExplorerRef,
    beginBusy,
    runWithRemoteGuard,
    clearLivePushTimer,
    recomputePendingDelta,
    setPendingDelta,
    setBoundCount,
    setLastError,
    setLastSyncedAt,
  });

  return {
    status,
    endpointUrl,
    setEndpointUrl,
    workspaceIdtf,
    setWorkspaceIdtf,
    syncMode,
    setSyncMode,
    pendingDelta,
    boundCount,
    busyAction,
    lastError,
    clearError: useCallback(() => setLastError(null), []),
    lastSyncedAt,
    drafts,
    updateDrafts,
    searchHits: kbOps.searchHits,
    searchQuery: kbOps.searchQuery,
    lastTemplateSummary: kbOps.lastTemplateSummary,
    actionClasses: kbOps.actionClasses,
    actionClassesLoaded: kbOps.actionClassesLoaded,
    lastActionResult: kbOps.lastActionResult,
    connect,
    disconnect,
    pushNow,
    pullWorkspace: kbOps.pullWorkspace,
    pullStructure: kbOps.pullStructure,
    pullNeighborhood: kbOps.pullNeighborhood,
    searchKb: kbOps.searchKb,
    runTemplateSearch: kbOps.runTemplateSearch,
    refreshActionClasses: kbOps.refreshActionClasses,
    runAction: kbOps.runAction,
    applyActionResult: kbOps.applyActionResult,
  };
}
