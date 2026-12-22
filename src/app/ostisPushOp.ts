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
import { isValidWireSystemIdtf, type OstisSyncEngine } from '../ostis/index.ts';
import {
  formatOstisErrorHint,
  resolveEffectiveWorkspaceIdtf,
  type OstisErrorHint,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import { applyAssignedAddrsToProjection, mergeDeltaIntoProjection } from './ostisProjectionState.ts';
import type { OstisBusyAction } from './ostisSyncOps.ts';

/** Recorded remote `ScEvent` delta received while an outbound Push was in flight. */
export interface MidPushRemoteDeltaRecord {
  readonly delta: ScMemoryDelta;
  readonly deletedIds: readonly string[];
  readonly appliedIds: ReadonlySet<string>;
}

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
  readonly midPushRemoteDeltasRef: React.RefObject<MidPushRemoteDeltaRecord[]>;
  readonly pushingRef: React.RefObject<boolean>;
  readonly pullInFlightCountRef: React.RefObject<number>;
  readonly runWithRemoteGuard: <T>(fn: () => T) => T;
  readonly clearLivePushTimer: () => void;
  readonly recomputePendingDelta: (force?: boolean) => PendingDeltaSummary;
  readonly scheduleLivePushIfNeeded: (precomputed?: PendingDeltaSummary) => void;
  readonly beginBusy: (action: OstisBusyAction) => () => void;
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
    pushingRef,
    pullInFlightCountRef,
    runWithRemoteGuard,
    clearLivePushTimer,
    recomputePendingDelta,
    scheduleLivePushIfNeeded,
    beginBusy,
    setLastError,
    setLastSyncedAt,
  } = host;

  return useCallback(async (): Promise<boolean> => {
    const engine = engineRef.current;
    // C2: Block push while any pull/template operation is in flight so delayed timers never wipe remote KB.
    if (
      engine === null ||
      statusRef.current !== 'connected' ||
      pushingRef.current ||
      pullInFlightCountRef.current > 0
    ) {
      return false;
    }

    // M4: Validate workspace identifier and unify empty fallback to DEFAULT_WORKSPACE_IDTF across Push & Pull.
    const rawWs = workspaceIdtfRef.current.trim();
    if (rawWs.length > 0 && !isValidWireSystemIdtf(rawWs)) {
      if (mountedRef.current) {
        setLastError(
          formatOstisErrorHint(
            new Error('Имя рабочей области должно быть валидным ASCII system_idtf (латиница, цифры, _)'),
            endpointUrlRef.current,
          ),
        );
      }
      return false;
    }
    const effectiveWs = resolveEffectiveWorkspaceIdtf(rawWs);

    clearLivePushTimer();
    pushingRef.current = true;
    midPushRemoteDeltasRef.current = [];
    const pushEpoch = sessionEpochRef.current;
    const pushDoc = controller.getDocument();
    const releaseBusy = beginBusy('push');
    if (mountedRef.current) setLastError(null);
    let needsFollowUpSummary: PendingDeltaSummary | null = null;
    try {
      const projection = projectDocumentSemantics(pushDoc);
      const baseline = lastSyncedProjectionRef.current;
      const report =
        baseline.elements.size === 0
          ? await engine.pushProjection(projection, { workspaceIdtf: effectiveWs })
          : await engine.applyDelta(computeSemanticDelta(baseline, projection, { ignoreScAddr: true }), {
              projection,
              previousProjection: baseline,
              workspaceIdtf: effectiveWs,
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
        runWithRemoteGuard(() => {
          controller.bindScAddrs(report.assignedAddrs);
        });
      }
      const postBindProj = projectDocumentSemantics(controller.getDocument());
      let committed = applyAssignedAddrsToProjection(projection, report.assignedAddrs);
      for (const remote of midPushRemoteDeltasRef.current) {
        committed = mergeDeltaIntoProjection(
          committed,
          remote.delta,
          postBindProj,
          remote.deletedIds,
          remote.appliedIds,
        );
      }
      lastSyncedProjectionRef.current = committed;
      setLastSyncedAt(Date.now());
      const remaining = recomputePendingDelta(true);
      if (syncModeRef.current === 'live' && remaining.total > 0) {
        needsFollowUpSummary = remaining;
      }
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
      releaseBusy();
      if (needsFollowUpSummary !== null) scheduleLivePushIfNeeded(needsFollowUpSummary);
    }
  }, [
    beginBusy,
    clearLivePushTimer,
    controller,
    endpointUrlRef,
    engineRef,
    lastSyncedProjectionRef,
    midPushRemoteDeltasRef,
    mountedRef,
    pullInFlightCountRef,
    pushingRef,
    recomputePendingDelta,
    runWithRemoteGuard,
    scheduleLivePushIfNeeded,
    sessionEpochRef,
    setLastError,
    setLastSyncedAt,
    showToastRef,
    statusRef,
    syncModeRef,
    workspaceIdtfRef,
  ]);
}
