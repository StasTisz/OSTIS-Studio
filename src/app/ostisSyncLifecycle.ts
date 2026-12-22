/*
 * React lifecycle hooks for `OstisSyncEngine` status/delta/reset/controller wiring,
 * terminal-error cleanup (C6), local document-switch isolation (C3/C8), and connect/disconnect actions.
 */

import { useCallback, useEffect } from 'react';
import type { ScgDocument } from '../core/model.ts';
import {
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
  type OstisSyncEngineOptions,
  type WebSocketFactory,
} from '../ostis/index.ts';
import { createBrowserWebSocketFactory, validateWsEndpointUrl } from './browserWebSocket.ts';
import {
  EMPTY_DELTA_SUMMARY,
  formatOstisErrorHint,
  resolveEffectiveWorkspaceIdtf,
  type OstisErrorHint,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import { createEmptyProjection, extractBoundProjection } from './ostisProjectionState.ts';
import type { OstisBusyAction } from './ostisSyncOps.ts';

/** Collaborator refs consumed by `useOstisEngineLifecycle` to wire engine & controller events cleanly. */
export interface OstisLifecycleHost {
  readonly controller: EditorController;
  readonly engineRef: React.RefObject<OstisSyncEngine | null>;
  readonly mountedRef: React.RefObject<boolean>;
  readonly sessionEpochRef: React.RefObject<number>;
  readonly connectSeqRef: React.RefObject<number>;
  readonly lastDocRef: React.RefObject<ScgDocument>;
  readonly statusRef: React.RefObject<ScConnectionStatus>;
  readonly syncModeRef: React.RefObject<ScSyncMode>;
  readonly endpointUrlRef: React.RefObject<string>;
  readonly workspaceIdtfRef: React.RefObject<string>;
  readonly showToastRef: React.RefObject<(message: string) => void>;
  readonly lastSyncedProjectionRef: React.RefObject<SemanticDocumentProjection>;
  readonly deferredDeltasRef: React.RefObject<ScMemoryDelta[]>;
  readonly applyingRemoteDepthRef: React.RefObject<number>;
  readonly wsFactoryRef: React.RefObject<WebSocketFactory | undefined>;
  readonly schedulerRef: React.RefObject<OstisScheduler | undefined>;
  readonly establishMarkerRef: React.RefObject<boolean | undefined>;
  readonly transportOptionsRef: React.RefObject<OstisSyncEngineOptions['transportOptions']>;
  readonly resetExplorerRef: React.RefObject<() => void>;
  readonly runWithRemoteGuard: <T>(fn: () => T) => T;
  readonly clearLivePushTimer: () => void;
  readonly applyIncomingDeltaNow: (delta: ScMemoryDelta) => void;
  readonly flushDeferredDeltas: () => void;
  readonly recomputePendingDelta: (force?: boolean) => PendingDeltaSummary;
  readonly scheduleLivePushIfNeeded: (precomputed?: PendingDeltaSummary) => void;
  readonly setStatus: React.Dispatch<React.SetStateAction<ScConnectionStatus>>;
  readonly setSyncModeState: React.Dispatch<React.SetStateAction<ScSyncMode>>;
  readonly setPendingDelta: React.Dispatch<React.SetStateAction<PendingDeltaSummary>>;
  readonly setBoundCount: React.Dispatch<React.SetStateAction<number>>;
  readonly setLastError: React.Dispatch<React.SetStateAction<OstisErrorHint | null>>;
  readonly setLastSyncedAt: React.Dispatch<React.SetStateAction<number | null>>;
}

/** Sub-hook instantiating `OstisSyncEngine` and wiring status, error/reset (C6), delta, doc-switch (C3/C8), and pagehide. */
export function useOstisEngineLifecycle(host: OstisLifecycleHost): void {
  const {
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
  } = host;

  useEffect(() => {
    mountedRef.current = true;
    const engine = new OstisSyncEngine({
      webSocketFactory: wsFactoryRef.current ?? createBrowserWebSocketFactory(),
      workspaceIdtf: resolveEffectiveWorkspaceIdtf(workspaceIdtfRef.current),
      ...(schedulerRef.current !== undefined ? { scheduler: schedulerRef.current } : {}),
      ...(establishMarkerRef.current !== undefined ? { establishSessionMarker: establishMarkerRef.current } : {}),
      ...(transportOptionsRef.current !== undefined ? { transportOptions: transportOptionsRef.current } : {}),
      onProtocolError: (err) => {
        if (mountedRef.current) setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
      },
    });
    engineRef.current = engine;

    const resetBoundSessionState = (dropLiveMode: boolean): void => {
      sessionEpochRef.current++;
      clearLivePushTimer();
      deferredDeltasRef.current.length = 0;
      if (dropLiveMode && syncModeRef.current === 'live') {
        syncModeRef.current = 'manual';
        setSyncModeState('manual');
      }
      runWithRemoteGuard(() => {
        controller.unbindScAddrs();
        lastSyncedProjectionRef.current = createEmptyProjection();
      });
      setPendingDelta(EMPTY_DELTA_SUMMARY);
      setBoundCount(0);
      setLastSyncedAt(null);
      resetExplorerRef.current();
      recomputePendingDelta(true);
    };

    const unsubStatus = engine.subscribeStatus((next) => {
      statusRef.current = next;
      if (!mountedRef.current) return;
      setStatus(next);
      if (next === 'disconnected') {
        clearLivePushTimer();
        deferredDeltasRef.current.length = 0;
        setPendingDelta(EMPTY_DELTA_SUMMARY);
        setLastSyncedAt(null);
        resetExplorerRef.current();
        recomputePendingDelta(true);
      } else if (next === 'error') {
        // C6: Terminal error invalidates the session; unbind stale @scAddr so reconnect to a rebuilt server is safe.
        resetBoundSessionState(true);
      } else if (next === 'connected') {
        recomputePendingDelta(true);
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
      resetBoundSessionState(false);
      showToastRef.current(
        event.reason === 'server_restarted'
          ? 'Сервер sc-machine был перезапущен — адреса @scAddr сброшены'
          : 'Адрес сервера изменён — привязки @scAddr очищены',
      );
    });

    const unsubCtrl = controller.subscribe(() => {
      if (!mountedRef.current) return;
      // C7: Guard reentrancy BEFORE flushDeferredDeltas so commitPulledResult('replace') never replays stale deltas.
      if (applyingRemoteDepthRef.current > 0) return;

      const curDoc = controller.getDocument();
      if (curDoc !== lastDocRef.current) {
        lastDocRef.current = curDoc;
        sessionEpochRef.current++;
        clearLivePushTimer();
        deferredDeltasRef.current.length = 0;
        const nextBaseline = extractBoundProjection(projectDocumentSemantics(curDoc));
        lastSyncedProjectionRef.current = nextBaseline;
        // C3 + C8: On local doc switch in connected OR reconnecting state, clear extra watches, pause workspace
        // events until explicit Pull/Push, and drop Live Sync back to manual so local files stay isolated.
        if (statusRef.current !== 'disconnected') {
          void engine
            .trackProjection(nextBaseline, { clearExtraWatchedStructures: true, pauseWorkspaceWatch: true })
            .catch(() => undefined);
        }
        if (syncModeRef.current === 'live') {
          syncModeRef.current = 'manual';
          setSyncModeState('manual');
          showToastRef.current('Открыт другой документ — Live Sync переключён в ручной режим');
        }
      }

      flushDeferredDeltas();
      if (applyingRemoteDepthRef.current > 0) return;
      const summary = recomputePendingDelta();
      scheduleLivePushIfNeeded(summary);
    });

    const onPageHide = (): void => {
      if (statusRef.current !== 'disconnected') void engine.disconnect();
    };
    if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

    return () => {
      mountedRef.current = false;
      connectSeqRef.current++;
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
    applyingRemoteDepthRef,
    clearLivePushTimer,
    connectSeqRef,
    controller,
    deferredDeltasRef,
    endpointUrlRef,
    engineRef,
    establishMarkerRef,
    flushDeferredDeltas,
    lastDocRef,
    lastSyncedProjectionRef,
    mountedRef,
    recomputePendingDelta,
    resetExplorerRef,
    runWithRemoteGuard,
    scheduleLivePushIfNeeded,
    schedulerRef,
    sessionEpochRef,
    setBoundCount,
    setLastError,
    setLastSyncedAt,
    setPendingDelta,
    setStatus,
    setSyncModeState,
    showToastRef,
    statusRef,
    syncModeRef,
    transportOptionsRef,
    workspaceIdtfRef,
    wsFactoryRef,
  ]);
}

/** Collaborator refs consumed by `useOstisConnectionActions` for `connect` and `disconnect`. */
export interface OstisConnectionActionsHost {
  readonly controller: EditorController;
  readonly engineRef: React.RefObject<OstisSyncEngine | null>;
  readonly mountedRef: React.RefObject<boolean>;
  readonly sessionEpochRef: React.RefObject<number>;
  readonly connectSeqRef: React.RefObject<number>;
  readonly lastDocRef: React.RefObject<ScgDocument>;
  readonly statusRef: React.RefObject<ScConnectionStatus>;
  readonly endpointUrlRef: React.RefObject<string>;
  readonly workspaceIdtfRef: React.RefObject<string>;
  readonly showToastRef: React.RefObject<(message: string) => void>;
  readonly lastSyncedProjectionRef: React.RefObject<SemanticDocumentProjection>;
  readonly deferredDeltasRef: React.RefObject<ScMemoryDelta[]>;
  readonly resetExplorerRef: React.RefObject<() => void>;
  readonly beginBusy: (action: OstisBusyAction) => () => void;
  readonly runWithRemoteGuard: <T>(fn: () => T) => T;
  readonly clearLivePushTimer: () => void;
  readonly recomputePendingDelta: (force?: boolean) => PendingDeltaSummary;
  readonly setPendingDelta: React.Dispatch<React.SetStateAction<PendingDeltaSummary>>;
  readonly setBoundCount: React.Dispatch<React.SetStateAction<number>>;
  readonly setLastError: React.Dispatch<React.SetStateAction<OstisErrorHint | null>>;
  readonly setLastSyncedAt: React.Dispatch<React.SetStateAction<number | null>>;
}

/** Sub-hook encapsulating validated `connect()` (with C6 stale-addr unbind) and clean `disconnect()`. */
export function useOstisConnectionActions(host: OstisConnectionActionsHost): {
  readonly connect: () => Promise<boolean>;
  readonly disconnect: () => Promise<void>;
} {
  const {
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
  } = host;

  const connect = useCallback(async (): Promise<boolean> => {
    const engine = engineRef.current;
    if (engine === null) return false;
    let normalizedUrl: string;
    try {
      normalizedUrl = validateWsEndpointUrl(endpointUrlRef.current);
      const rawWs = workspaceIdtfRef.current.trim();
      if (rawWs.length > 0 && !isValidWireSystemIdtf(rawWs)) {
        throw new Error('Имя рабочей области должно быть валидным ASCII system_idtf (латиница, цифры, _)');
      }
      engine.setWorkspaceIdtf(resolveEffectiveWorkspaceIdtf(rawWs));
    } catch (err) {
      if (mountedRef.current) setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
      return false;
    }

    const connectSeq = ++connectSeqRef.current;
    sessionEpochRef.current++;
    const releaseBusy = beginBusy('connect');
    if (mountedRef.current) setLastError(null);
    try {
      // C6: Defensively clear any leftover @scAddr before starting a fresh session from disconnected/error.
      if (statusRef.current === 'disconnected' || statusRef.current === 'error') {
        runWithRemoteGuard(() => {
          controller.unbindScAddrs();
          lastSyncedProjectionRef.current = createEmptyProjection();
        });
      }
      await engine.connect(normalizedUrl);
      if (!mountedRef.current || connectSeq !== connectSeqRef.current) return false;
      lastDocRef.current = controller.getDocument();
      const currentProj = projectDocumentSemantics(lastDocRef.current);
      lastSyncedProjectionRef.current = extractBoundProjection(currentProj);
      await engine.trackProjection(lastSyncedProjectionRef.current);
      if (!mountedRef.current || connectSeq !== connectSeqRef.current) return false;
      recomputePendingDelta(true);
      showToastRef.current(`Подключено к ${normalizedUrl}`);
      return true;
    } catch (err) {
      if (mountedRef.current && connectSeq === connectSeqRef.current) {
        setLastError(formatOstisErrorHint(err, normalizedUrl));
        showToastRef.current('Не удалось подключиться к sc-server');
      }
      return false;
    } finally {
      releaseBusy();
    }
  }, [
    beginBusy,
    connectSeqRef,
    controller,
    endpointUrlRef,
    engineRef,
    lastDocRef,
    lastSyncedProjectionRef,
    mountedRef,
    recomputePendingDelta,
    runWithRemoteGuard,
    sessionEpochRef,
    setLastError,
    showToastRef,
    statusRef,
    workspaceIdtfRef,
  ]);

  const disconnect = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (engine === null) return;
    connectSeqRef.current++;
    sessionEpochRef.current++;
    clearLivePushTimer();
    deferredDeltasRef.current.length = 0;
    const releaseBusy = beginBusy('disconnect');
    try {
      await engine.disconnect();
      if (!mountedRef.current) return;
      runWithRemoteGuard(() => {
        controller.unbindScAddrs();
        lastSyncedProjectionRef.current = createEmptyProjection();
      });
      setPendingDelta(EMPTY_DELTA_SUMMARY);
      setBoundCount(0);
      setLastSyncedAt(null);
      resetExplorerRef.current();
      recomputePendingDelta(true);
      showToastRef.current('Отключено от sc-server');
    } finally {
      releaseBusy();
    }
  }, [
    beginBusy,
    clearLivePushTimer,
    connectSeqRef,
    controller,
    deferredDeltasRef,
    engineRef,
    lastSyncedProjectionRef,
    mountedRef,
    recomputePendingDelta,
    resetExplorerRef,
    runWithRemoteGuard,
    sessionEpochRef,
    setBoundCount,
    setLastSyncedAt,
    setPendingDelta,
    showToastRef,
  ]);

  return { connect, disconnect };
}
