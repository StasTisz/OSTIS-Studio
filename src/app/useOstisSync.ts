/*
 * React hook coordinating `EditorController` <-> `OstisSyncEngine`:
 * - Manual Push/Pull by default (`+N ~M -K` pending delta) + optional Live Auto-Sync debounce.
 * - Pauses incoming `ScEvent` deltas while an interactive pointer gesture is active.
 * - Applies remote/pulled deltas via `computeIncrementalLayout` without polluting Undo history.
 * - Handles `pagehide` and unmount cleanup with zero leaked timers, listeners, or subscriptions.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  computeSemanticDelta,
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
  OstisSyncEngine,
  type OstisScheduler,
  type PullResult,
  type WebSocketFactory,
} from '../ostis/index.ts';
import { createBrowserWebSocketFactory, DEFAULT_OSTIS_WS_URL, validateWsEndpointUrl } from './browserWebSocket.ts';
import {
  applyExternalDeltaWithLayout,
  applyPulledResultToController,
  countBoundElements,
  createEmptyProjection,
  EMPTY_DELTA_SUMMARY,
  extractBoundProjection,
  formatOstisErrorHint,
  mergeDeltaIntoProjection,
  readStoredString,
  summarizeSemanticDelta,
  writeStoredString,
  type OstisErrorHint,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import { useOstisPushOperation } from './ostisPushOp.ts';
import {
  useOstisKbOperations,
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

  const engineRef = useRef<OstisSyncEngine | null>(null);
  const mountedRef = useRef(true);
  const sessionEpochRef = useRef(0);
  const lastDocRef = useRef(controller.getDocument());
  const statusRef = useRef<ScConnectionStatus>('disconnected');
  const syncModeRef = useRef<ScSyncMode>('manual');
  const endpointUrlRef = useRef(endpointUrl);
  const workspaceIdtfRef = useRef(workspaceIdtf);
  const showToastRef = useRef(showToast);
  const lastSyncedProjectionRef = useRef<SemanticDocumentProjection>(createEmptyProjection());
  const deferredDeltasRef = useRef<ScMemoryDelta[]>([]);
  const midPushRemoteDeltasRef = useRef<
    Array<{ readonly delta: ScMemoryDelta; readonly deletedIds: readonly string[] }>
  >([]);
  const applyingRemoteRef = useRef(false);
  const pushingRef = useRef(false);
  const livePushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsFactoryRef = useRef<WebSocketFactory | undefined>(options?.webSocketFactory);
  const schedulerRef = useRef<OstisScheduler | undefined>(options?.scheduler);
  const establishMarkerRef = useRef<boolean | undefined>(options?.establishSessionMarker);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const clearLivePushTimer = useCallback((): void => {
    if (livePushTimerRef.current !== null) {
      clearTimeout(livePushTimerRef.current);
      livePushTimerRef.current = null;
    }
  }, []);

  const recomputePendingDelta = useCallback((): PendingDeltaSummary => {
    const nextBound = countBoundElements(controller);
    if (mountedRef.current) setBoundCount(nextBound);
    if (statusRef.current !== 'connected') {
      if (mountedRef.current) setPendingDelta(EMPTY_DELTA_SUMMARY);
      return EMPTY_DELTA_SUMMARY;
    }
    const current = projectDocumentSemantics(controller.getDocument());
    const delta = computeSemanticDelta(lastSyncedProjectionRef.current, current, { ignoreScAddr: true });
    const summary = summarizeSemanticDelta(delta);
    if (mountedRef.current) setPendingDelta(summary);
    return summary;
  }, [controller]);

  const applyIncomingDeltaNow = useCallback(
    (delta: ScMemoryDelta): void => {
      applyingRemoteRef.current = true;
      try {
        const applied = applyExternalDeltaWithLayout(controller, delta, false);
        const currentProj = projectDocumentSemantics(controller.getDocument());
        lastSyncedProjectionRef.current = mergeDeltaIntoProjection(
          lastSyncedProjectionRef.current,
          delta,
          currentProj,
          applied.deletedIds,
        );
        if (pushingRef.current) {
          midPushRemoteDeltasRef.current.push({ delta, deletedIds: applied.deletedIds });
        }
        if (applied.historyReset) {
          showToastRef.current('История отмены сброшена из-за внешнего изменения в базе знаний');
        }
      } finally {
        applyingRemoteRef.current = false;
      }
      recomputePendingDelta();
    },
    [controller, recomputePendingDelta],
  );

  const flushDeferredDeltas = useCallback((): void => {
    if (controller.getGesture() !== null || deferredDeltasRef.current.length === 0) return;
    const batch = deferredDeltasRef.current.splice(0, deferredDeltasRef.current.length);
    for (const delta of batch) applyIncomingDeltaNow(delta);
  }, [applyIncomingDeltaNow, controller]);

  const commitPulledResult = useCallback(
    (result: PullResult, mode: 'merge' | 'replace', toastLabel: string): void => {
      applyingRemoteRef.current = true;
      try {
        const applied = applyPulledResultToController(controller, result, mode);
        lastDocRef.current = controller.getDocument();
        const currentProj = projectDocumentSemantics(controller.getDocument());
        lastSyncedProjectionRef.current =
          mode === 'replace'
            ? currentProj
            : mergeDeltaIntoProjection(lastSyncedProjectionRef.current, result.delta, currentProj, applied.deletedIds);
        const engine = engineRef.current;
        if (engine !== null && statusRef.current === 'connected') {
          void engine.trackProjection(currentProj).catch(() => undefined);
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
      } finally {
        applyingRemoteRef.current = false;
      }
      recomputePendingDelta();
    },
    [controller, recomputePendingDelta],
  );

  const kbOps = useOstisKbOperations({
    engineRef,
    mountedRef,
    sessionEpochRef,
    statusRef,
    endpointUrlRef,
    workspaceIdtfRef,
    showToastRef,
    setBusyAction,
    setLastError,
    commitPulledResult,
  });
  const resetExplorerRef = useRef(kbOps.resetExplorerState);
  resetExplorerRef.current = kbOps.resetExplorerState;

  const pushNowRef = useRef<() => Promise<boolean>>(async () => false);
  const scheduleLivePushIfNeeded = useCallback((): void => {
    if (
      syncModeRef.current !== 'live' ||
      statusRef.current !== 'connected' ||
      applyingRemoteRef.current ||
      pushingRef.current ||
      controller.getGesture() !== null
    ) {
      return;
    }
    const summary = recomputePendingDelta();
    if (summary.total === 0) return;
    clearLivePushTimer();
    livePushTimerRef.current = setTimeout(() => {
      livePushTimerRef.current = null;
      if (mountedRef.current && syncModeRef.current === 'live' && statusRef.current === 'connected') {
        void pushNowRef.current();
      }
    }, LIVE_PUSH_DEBOUNCE_MS);
  }, [clearLivePushTimer, controller, recomputePendingDelta]);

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
    applyingRemoteRef,
    pushingRef,
    clearLivePushTimer,
    recomputePendingDelta,
    scheduleLivePushIfNeeded,
    setBusyAction,
    setLastError,
    setLastSyncedAt,
  });
  pushNowRef.current = pushNow;

  // Instantiate engine once, wire status/delta/reset listeners, controller listener, and pagehide cleanup.
  useEffect(() => {
    mountedRef.current = true;
    const engine = new OstisSyncEngine({
      webSocketFactory: wsFactoryRef.current ?? createBrowserWebSocketFactory(),
      workspaceIdtf: workspaceIdtfRef.current,
      ...(schedulerRef.current !== undefined ? { scheduler: schedulerRef.current } : {}),
      ...(establishMarkerRef.current !== undefined ? { establishSessionMarker: establishMarkerRef.current } : {}),
      onProtocolError: (err) => {
        if (mountedRef.current) setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
      },
    });
    engineRef.current = engine;

    const unsubStatus = engine.subscribeStatus((next) => {
      statusRef.current = next;
      if (!mountedRef.current) return;
      setStatus(next);
      if (next === 'disconnected') {
        clearLivePushTimer();
        deferredDeltasRef.current.length = 0;
        setPendingDelta(EMPTY_DELTA_SUMMARY);
        resetExplorerRef.current();
      } else if (next === 'connected') {
        recomputePendingDelta();
      }
    });

    const unsubDelta = engine.subscribeDelta((delta) => {
      if (!mountedRef.current) return;
      if (controller.getGesture() !== null) {
        deferredDeltasRef.current.push(delta);
        return;
      }
      applyIncomingDeltaNow(delta);
    });

    const unsubReset = engine.subscribeSessionReset((event) => {
      if (!mountedRef.current) return;
      sessionEpochRef.current++;
      clearLivePushTimer();
      deferredDeltasRef.current.length = 0;
      applyingRemoteRef.current = true;
      try {
        controller.unbindScAddrs();
        lastSyncedProjectionRef.current = createEmptyProjection();
      } finally {
        applyingRemoteRef.current = false;
      }
      resetExplorerRef.current();
      recomputePendingDelta();
      showToastRef.current(
        event.reason === 'server_restarted'
          ? 'Сервер sc-machine был перезапущен — адреса @scAddr сброшены'
          : 'Адрес сервера изменён — привязки @scAddr очищены',
      );
    });

    const unsubCtrl = controller.subscribe(() => {
      if (!mountedRef.current) return;
      const curDoc = controller.getDocument();
      if (curDoc !== lastDocRef.current) {
        lastDocRef.current = curDoc;
        if (!applyingRemoteRef.current) {
          sessionEpochRef.current++;
          clearLivePushTimer();
          deferredDeltasRef.current.length = 0;
          const nextBaseline = extractBoundProjection(projectDocumentSemantics(curDoc));
          lastSyncedProjectionRef.current = nextBaseline;
          if (statusRef.current === 'connected') {
            void engine.trackProjection(nextBaseline).catch(() => undefined);
            if (syncModeRef.current === 'live') {
              syncModeRef.current = 'manual';
              setSyncModeState('manual');
              showToastRef.current('Открыт другой документ — Live Sync переключён в ручной режим');
            }
          }
        }
      }
      flushDeferredDeltas();
      if (applyingRemoteRef.current) return;
      recomputePendingDelta();
      scheduleLivePushIfNeeded();
    });

    const onPageHide = (): void => {
      if (statusRef.current !== 'disconnected') void engine.disconnect();
    };
    if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

    return () => {
      mountedRef.current = false;
      clearLivePushTimer();
      deferredDeltasRef.current.length = 0;
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      unsubCtrl();
      unsubReset();
      unsubDelta();
      unsubStatus();
      engineRef.current = null;
      void engine.dispose();
    };
  }, [
    applyIncomingDeltaNow,
    clearLivePushTimer,
    controller,
    flushDeferredDeltas,
    recomputePendingDelta,
    scheduleLivePushIfNeeded,
  ]);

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
      writeStoredString(STORAGE_WS_KEY, trimmed || DEFAULT_WORKSPACE_IDTF);
      try {
        engineRef.current?.setWorkspaceIdtf(trimmed);
      } catch {
        // Keep input editable; validation surfaces on connect/push.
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

  const connect = useCallback(async (): Promise<boolean> => {
    const engine = engineRef.current;
    if (engine === null) return false;
    let normalizedUrl: string;
    try {
      normalizedUrl = validateWsEndpointUrl(endpointUrlRef.current);
      const ws = workspaceIdtfRef.current.trim();
      if (ws.length > 0 && !isValidWireSystemIdtf(ws)) {
        throw new Error('Имя рабочей области должно быть валидным ASCII system_idtf (латиница, цифры, _)');
      }
      engine.setWorkspaceIdtf(ws);
    } catch (err) {
      if (mountedRef.current) setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
      return false;
    }

    const connectEpoch = ++sessionEpochRef.current;
    if (mountedRef.current) {
      setBusyAction('connect');
      setLastError(null);
    }
    try {
      await engine.connect(normalizedUrl);
      if (!mountedRef.current || connectEpoch !== sessionEpochRef.current) return false;
      lastDocRef.current = controller.getDocument();
      const currentProj = projectDocumentSemantics(lastDocRef.current);
      lastSyncedProjectionRef.current = extractBoundProjection(currentProj);
      await engine.trackProjection(lastSyncedProjectionRef.current);
      if (!mountedRef.current || connectEpoch !== sessionEpochRef.current) return false;
      recomputePendingDelta();
      showToastRef.current(`Подключено к ${normalizedUrl}`);
      return true;
    } catch (err) {
      if (mountedRef.current && connectEpoch === sessionEpochRef.current) {
        setLastError(formatOstisErrorHint(err, normalizedUrl));
        showToastRef.current('Не удалось подключиться к sc-server');
      }
      return false;
    } finally {
      if (mountedRef.current) setBusyAction((cur) => (cur === 'connect' ? null : cur));
    }
  }, [controller, recomputePendingDelta]);

  const disconnect = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (engine === null) return;
    sessionEpochRef.current++;
    clearLivePushTimer();
    deferredDeltasRef.current.length = 0;
    if (mountedRef.current) setBusyAction('disconnect');
    try {
      await engine.disconnect();
      if (!mountedRef.current) return;
      applyingRemoteRef.current = true;
      try {
        controller.unbindScAddrs();
        lastSyncedProjectionRef.current = createEmptyProjection();
      } finally {
        applyingRemoteRef.current = false;
      }
      setPendingDelta(EMPTY_DELTA_SUMMARY);
      setBoundCount(0);
      kbOps.resetExplorerState();
      showToastRef.current('Отключено от sc-server');
    } finally {
      if (mountedRef.current) setBusyAction((cur) => (cur === 'disconnect' ? null : cur));
    }
  }, [clearLivePushTimer, controller, kbOps]);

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
