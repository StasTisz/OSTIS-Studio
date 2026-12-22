/*
 * Race-safe outbound Push operation extracted from `useOstisSync.ts` so every `src/app/` module stays <= 500 LOC.
 * Preserves mid-flight local canvas edits and concurrent remote `ScEvent` deltas when committing the synced baseline.
 */

import { useCallback } from 'react';
import {
  computeSemanticDelta,
  projectDocumentSemantics,
  type ScConnectionStatus,
  type ScMemoryDelta,
  type ScSyncMode,
  type SemanticDocumentProjection,
} from '../core/ostisBoundary.ts';
import type { EditorController } from '../input/controller.ts';
import type { OstisSyncEngine } from '../ostis/index.ts';
import {
  applyAssignedAddrsToProjection,
  formatOstisErrorHint,
  mergeDeltaIntoProjection,
  type OstisErrorHint,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import type { OstisBusyAction } from './ostisSyncOps.ts';

/** Collaborator refs consumed by `useOstisPushOperation` for race-safe Push + baseline reconciliation. */
export interface OstisPushOpHost {
  readonly controller: EditorController;
  readonly engineRef: React.RefObject<OstisSyncEngine | null>;
  readonly mountedRef: React.RefObject<boolean>;
  readonly sessionEpochRef: React.RefObject<number>;
  readonly statusRef: React.RefObject<ScConnectionStatus>;
  readonly syncModeRef: React.RefObject<ScSyncMode>;
  readonly endpointUrlRef: React.RefObject<string>;
  readonly workspaceIdtfRef: React.RefObject<string>;
  readonly showToastRef: React.RefObject<(message: string) => void>;
  readonly lastSyncedProjectionRef: React.RefObject<SemanticDocumentProjection>;
  readonly midPushRemoteDeltasRef: React.RefObject<
    Array<{ readonly delta: ScMemoryDelta; readonly deletedIds: readonly string[] }>
  >;
  readonly applyingRemoteRef: React.RefObject<boolean>;
  readonly pushingRef: React.RefObject<boolean>;
  readonly clearLivePushTimer: () => void;
  readonly recomputePendingDelta: () => PendingDeltaSummary;
  readonly scheduleLivePushIfNeeded: () => void;
  readonly setBusyAction: React.Dispatch<React.SetStateAction<OstisBusyAction | null>>;
  readonly setLastError: React.Dispatch<React.SetStateAction<OstisErrorHint | null>>;
  readonly setLastSyncedAt: React.Dispatch<React.SetStateAction<number | null>>;
}

/** Sub-hook encapsulating race-safe `pushNow` that preserves mid-flight local edits and remote deltas. */
export function useOstisPushOperation(host: OstisPushOpHost): () => Promise<boolean> {
  const {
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
  } = host;

  return useCallback(async (): Promise<boolean> => {
    const engine = engineRef.current;
    if (engine === null || statusRef.current !== 'connected' || pushingRef.current) return false;
    clearLivePushTimer();
    pushingRef.current = true;
    midPushRemoteDeltasRef.current = [];
    const pushEpoch = sessionEpochRef.current;
    const pushDoc = controller.getDocument();
    if (mountedRef.current) {
      setBusyAction('push');
      setLastError(null);
    }
    let needsFollowUpLivePush = false;
    try {
      const projection = projectDocumentSemantics(pushDoc);
      const baseline = lastSyncedProjectionRef.current;
      const report =
        baseline.elements.size === 0
          ? await engine.pushProjection(projection, { workspaceIdtf: workspaceIdtfRef.current })
          : await engine.applyDelta(computeSemanticDelta(baseline, projection, { ignoreScAddr: true }), {
              projection,
              previousProjection: baseline,
              workspaceIdtf: workspaceIdtfRef.current,
            });
      if (
        !mountedRef.current ||
        pushEpoch !== sessionEpochRef.current ||
        statusRef.current !== 'connected' ||
        controller.getDocument() !== pushDoc
      ) {
        return false;
      }
      if (report.assignedAddrs.size > 0) {
        applyingRemoteRef.current = true;
        try {
          controller.bindScAddrs(report.assignedAddrs);
        } finally {
          applyingRemoteRef.current = false;
        }
      }
      const postBindProj = projectDocumentSemantics(controller.getDocument());
      let committed = applyAssignedAddrsToProjection(projection, report.assignedAddrs);
      for (const remote of midPushRemoteDeltasRef.current) {
        committed = mergeDeltaIntoProjection(committed, remote.delta, postBindProj, remote.deletedIds);
      }
      lastSyncedProjectionRef.current = committed;
      setLastSyncedAt(Date.now());
      const remaining = recomputePendingDelta();
      needsFollowUpLivePush = syncModeRef.current === 'live' && remaining.total > 0;
      const warnNote = report.warnings.length > 0 ? ` (предупреждений: ${report.warnings.length})` : '';
      showToastRef.current(`Отправлено в sc-memory: ${report.syncedCount}${warnNote}`);
      return true;
    } catch (err) {
      if (mountedRef.current && pushEpoch === sessionEpochRef.current) {
        setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
        showToastRef.current('Не удалось отправить изменения в sc-server');
      }
      return false;
    } finally {
      pushingRef.current = false;
      midPushRemoteDeltasRef.current = [];
      if (mountedRef.current) setBusyAction((cur) => (cur === 'push' ? null : cur));
      if (needsFollowUpLivePush) scheduleLivePushIfNeeded();
    }
  }, [
    applyingRemoteRef,
    clearLivePushTimer,
    controller,
    endpointUrlRef,
    engineRef,
    lastSyncedProjectionRef,
    midPushRemoteDeltasRef,
    mountedRef,
    pushingRef,
    recomputePendingDelta,
    scheduleLivePushIfNeeded,
    sessionEpochRef,
    setBusyAction,
    setLastError,
    setLastSyncedAt,
    showToastRef,
    statusRef,
    syncModeRef,
    workspaceIdtfRef,
  ]);
}
