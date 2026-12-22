/*
 * Types and KB/template/action operation callbacks extracted from `useOstisSync.ts`
 * so every `src/app/` module stays well under `<= 500 LOC`.
 */

import { useCallback, useRef, useState } from 'react';
import type { ScAddr, ScConnectionStatus, ScSyncMode } from '../core/ostisBoundary.ts';
import {
  isValidWireSystemIdtf,
  type ActionClassInfo,
  type ActionRunResult,
  type KbSearchHit,
  type OstisScheduler,
  type OstisSyncEngine,
  type OstisSyncEngineOptions,
  type PullResult,
  type WebSocketFactory,
} from '../ostis/index.ts';
import {
  formatOstisErrorHint,
  resolveEffectiveWorkspaceIdtf,
  type OstisErrorHint,
  type PendingDeltaSummary,
} from './ostisHelpers.ts';
import type { OstisUiDrafts } from './ostisProjectionState.ts';

/** Active async operation indicator for `OstisPanel` buttons and progress states. */
export type OstisBusyAction =
  'connect' | 'disconnect' | 'push' | 'pull' | 'search' | 'template' | 'action' | 'action_classes';

/** Summary of the most recent SCs `ScTemplate` search executed from the Explorer. */
export interface TemplateSearchSummary {
  readonly scs: string;
  readonly matchCount: number;
  readonly elementCount: number;
  readonly truncated: boolean;
}

/** Optional DI overrides used by deterministic UI tests. */
export interface UseOstisSyncOptions {
  readonly webSocketFactory?: WebSocketFactory;
  readonly scheduler?: OstisScheduler;
  readonly establishSessionMarker?: boolean;
  readonly transportOptions?: OstisSyncEngineOptions['transportOptions'];
  readonly initialEndpointUrl?: string;
  readonly initialWorkspaceIdtf?: string;
}

/** Options controlling how `commitPulledResult` reconciles engine tracking and watches. */
export interface CommitPulledOptions {
  readonly syncEngineTrack?: boolean;
  readonly clearExtraOnReplace?: boolean;
  readonly keepExtraStructureAddr?: ScAddr;
}

/** Full UI state & actions contract exposed by `useOstisSync` to `TopBar`, `InspectorPanel`, and `OstisPanel`. */
export interface OstisSyncController {
  readonly status: ScConnectionStatus;
  readonly endpointUrl: string;
  setEndpointUrl(url: string): void;
  readonly workspaceIdtf: string;
  setWorkspaceIdtf(idtf: string): void;
  readonly syncMode: ScSyncMode;
  setSyncMode(mode: ScSyncMode): void;
  readonly pendingDelta: PendingDeltaSummary;
  readonly boundCount: number;
  readonly busyAction: OstisBusyAction | null;
  readonly lastError: OstisErrorHint | null;
  clearError(): void;
  readonly lastSyncedAt: number | null;
  readonly drafts: OstisUiDrafts;
  updateDrafts(updater: Partial<OstisUiDrafts> | ((prev: OstisUiDrafts) => OstisUiDrafts)): void;
  readonly searchHits: readonly KbSearchHit[];
  readonly searchQuery: string;
  readonly lastTemplateSummary: TemplateSearchSummary | null;
  readonly actionClasses: readonly ActionClassInfo[];
  readonly actionClassesLoaded: boolean;
  readonly lastActionResult: ActionRunResult | null;
  connect(): Promise<boolean>;
  disconnect(): Promise<void>;
  pushNow(): Promise<boolean>;
  pullWorkspace(mode?: 'merge' | 'replace'): Promise<boolean>;
  pullStructure(addrOrIdtf: ScAddr | string, mode?: 'merge' | 'replace'): Promise<boolean>;
  pullNeighborhood(addrOrIdtf: ScAddr | string, maxEdges?: number, mode?: 'merge' | 'replace'): Promise<boolean>;
  searchKb(query: string): Promise<void>;
  runTemplateSearch(scs: string, mode?: 'merge' | 'replace'): Promise<void>;
  refreshActionClasses(): Promise<void>;
  runAction(
    actionClass: ScAddr | string,
    args: readonly (ScAddr | string)[],
    timeoutMs?: number,
    autoApply?: boolean,
  ): Promise<ActionRunResult | null>;
  applyActionResult(result: ActionRunResult, mode?: 'merge' | 'replace'): void;
}

export interface OstisKbOpsHost {
  readonly engineRef: React.RefObject<OstisSyncEngine | null>;
  readonly mountedRef: React.RefObject<boolean>;
  readonly sessionEpochRef: React.RefObject<number>;
  readonly statusRef: React.RefObject<ScConnectionStatus>;
  readonly endpointUrlRef: React.RefObject<string>;
  readonly workspaceIdtfRef: React.RefObject<string>;
  readonly showToastRef: React.RefObject<(message: string) => void>;
  readonly pushingRef: React.RefObject<boolean>;
  readonly pullInFlightCountRef: React.RefObject<number>;
  readonly clearLivePushTimer: () => void;
  readonly beginBusy: (action: OstisBusyAction) => () => void;
  readonly setLastError: React.Dispatch<React.SetStateAction<OstisErrorHint | null>>;
  readonly clearQueryInputDraft: () => void;
  readonly commitPulledResult: (
    result: PullResult,
    mode: 'merge' | 'replace',
    toastLabel: string,
    options?: CommitPulledOptions,
  ) => void;
}

/** Sub-hook encapsulating pull, KB search, SCs template search, and sc-agent action runner state & callbacks. */
export function useOstisKbOperations(host: OstisKbOpsHost) {
  const {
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
  } = host;

  const [searchHits, setSearchHits] = useState<readonly KbSearchHit[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [lastTemplateSummary, setLastTemplateSummary] = useState<TemplateSearchSummary | null>(null);
  const [actionClasses, setActionClasses] = useState<readonly ActionClassInfo[]>([]);
  const [actionClassesLoaded, setActionClassesLoaded] = useState(false);
  const [lastActionResult, setLastActionResult] = useState<ActionRunResult | null>(null);

  const searchSeqRef = useRef(0);
  const actionClassesSeqRef = useRef(0);

  const isActiveSession = useCallback(
    (epoch: number): boolean =>
      mountedRef.current && epoch === sessionEpochRef.current && statusRef.current === 'connected',
    [mountedRef, sessionEpochRef, statusRef],
  );

  const resetExplorerState = useCallback((): void => {
    searchSeqRef.current++;
    actionClassesSeqRef.current++;
    setSearchHits([]);
    setSearchQuery('');
    setLastTemplateSummary(null);
    setActionClasses([]);
    setActionClassesLoaded(false);
    setLastActionResult(null);
    clearQueryInputDraft();
  }, [clearQueryInputDraft]);

  const pullStructure = useCallback(
    async (addrOrIdtf: ScAddr | string, mode: 'merge' | 'replace' = 'replace'): Promise<boolean> => {
      const engine = engineRef.current;
      if (engine === null || statusRef.current !== 'connected') return false;
      const epoch = sessionEpochRef.current;
      // C2: Cancel any pending live debounce timer and block concurrent push while pull is in flight.
      clearLivePushTimer();
      pullInFlightCountRef.current++;
      const releaseBusy = beginBusy('pull');
      if (mountedRef.current) setLastError(null);
      try {
        const result = await engine.pullStructure(addrOrIdtf);
        if (!isActiveSession(epoch)) return false;
        const label =
          typeof addrOrIdtf === 'string' ? `Загружена область «${addrOrIdtf}»` : `Загружена структура @${addrOrIdtf}`;
        // C8 + O2: On replace, clear prior extra watched structures ONLY after pull succeeds (keeping the newly pulled structure).
        commitPulledResult(result, mode, label, {
          syncEngineTrack: false,
          clearExtraOnReplace: mode === 'replace',
          ...(mode === 'replace' && result.rootAddr > 0 ? { keepExtraStructureAddr: result.rootAddr } : {}),
        });
        return true;
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Не удалось загрузить структуру из БЗ');
        }
        return false;
      } finally {
        pullInFlightCountRef.current = Math.max(0, pullInFlightCountRef.current - 1);
        releaseBusy();
      }
    },
    [
      beginBusy,
      clearLivePushTimer,
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      pullInFlightCountRef,
      sessionEpochRef,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  const pullWorkspace = useCallback(
    async (mode: 'merge' | 'replace' = 'replace'): Promise<boolean> => {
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
      const target = resolveEffectiveWorkspaceIdtf(rawWs);
      return pullStructure(target, mode);
    },
    [endpointUrlRef, mountedRef, pullStructure, setLastError, workspaceIdtfRef],
  );

  const pullNeighborhood = useCallback(
    async (addrOrIdtf: ScAddr | string, maxEdges = 100, mode: 'merge' | 'replace' = 'merge'): Promise<boolean> => {
      const engine = engineRef.current;
      if (engine === null || statusRef.current !== 'connected') return false;
      const epoch = sessionEpochRef.current;
      clearLivePushTimer();
      pullInFlightCountRef.current++;
      const releaseBusy = beginBusy('pull');
      if (mountedRef.current) setLastError(null);
      try {
        const result = await engine.pullNeighborhood(addrOrIdtf, { maxEdges });
        if (!isActiveSession(epoch)) return false;
        const label = typeof addrOrIdtf === 'string' ? `Окрестность «${addrOrIdtf}»` : `Окрестность @${addrOrIdtf}`;
        commitPulledResult(result, mode, label, { syncEngineTrack: false, clearExtraOnReplace: mode === 'replace' });
        return true;
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Не удалось загрузить окрестность узла');
        }
        return false;
      } finally {
        pullInFlightCountRef.current = Math.max(0, pullInFlightCountRef.current - 1);
        releaseBusy();
      }
    },
    [
      beginBusy,
      clearLivePushTimer,
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      pullInFlightCountRef,
      sessionEpochRef,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  const searchKb = useCallback(
    async (query: string): Promise<void> => {
      const engine = engineRef.current;
      const trimmed = query.trim();
      const seq = ++searchSeqRef.current;
      if (mountedRef.current) setSearchQuery(query);
      if (engine === null || statusRef.current !== 'connected') return;
      if (trimmed.length === 0) {
        if (mountedRef.current) setSearchHits([]);
        return;
      }
      const epoch = sessionEpochRef.current;
      const releaseBusy = beginBusy('search');
      if (mountedRef.current) setLastError(null);
      try {
        const hits = await engine.searchByText(trimmed, { limit: 25 });
        if (isActiveSession(epoch) && seq === searchSeqRef.current) setSearchHits(hits);
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current && seq === searchSeqRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
        }
      } finally {
        releaseBusy();
      }
    },
    [beginBusy, endpointUrlRef, engineRef, isActiveSession, mountedRef, sessionEpochRef, setLastError, statusRef],
  );

  const runTemplateSearch = useCallback(
    async (scs: string, mode: 'merge' | 'replace' = 'merge'): Promise<void> => {
      const engine = engineRef.current;
      const trimmed = scs.trim();
      if (engine === null || statusRef.current !== 'connected' || trimmed.length === 0) return;
      const epoch = sessionEpochRef.current;
      clearLivePushTimer();
      pullInFlightCountRef.current++;
      const releaseBusy = beginBusy('template');
      if (mountedRef.current) setLastError(null);
      try {
        const result = await engine.searchByTemplate({ kind: 'scs', scs: trimmed }, undefined, { maxEdges: 100 });
        if (!isActiveSession(epoch)) return;
        setLastTemplateSummary({
          scs: trimmed,
          matchCount: result.matches.length,
          elementCount: result.projection.elements.size,
          truncated: result.truncated,
        });
        if (result.matches.length === 0) {
          showToastRef.current('По шаблону ничего не найдено');
          return;
        }
        commitPulledResult(result, mode, `Шаблон (${result.matches.length} совп.)`, {
          syncEngineTrack: false,
          clearExtraOnReplace: mode === 'replace',
        });
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Ошибка поиска по SCs-шаблону');
        }
      } finally {
        pullInFlightCountRef.current = Math.max(0, pullInFlightCountRef.current - 1);
        releaseBusy();
      }
    },
    [
      beginBusy,
      clearLivePushTimer,
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      pullInFlightCountRef,
      sessionEpochRef,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  const refreshActionClasses = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (engine === null || statusRef.current !== 'connected') return;
    const epoch = sessionEpochRef.current;
    const seq = ++actionClassesSeqRef.current;
    const releaseBusy = beginBusy('action_classes');
    try {
      const list = await engine.listActionClasses({ limit: 64 });
      if (isActiveSession(epoch) && seq === actionClassesSeqRef.current) {
        setActionClasses(list);
        setActionClassesLoaded(true);
      }
    } catch (err) {
      if (mountedRef.current && epoch === sessionEpochRef.current && seq === actionClassesSeqRef.current) {
        setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
      }
    } finally {
      releaseBusy();
    }
  }, [beginBusy, endpointUrlRef, engineRef, isActiveSession, mountedRef, sessionEpochRef, setLastError, statusRef]);

  const applyActionResult = useCallback(
    (result: ActionRunResult, mode: 'merge' | 'replace' = 'merge'): void => {
      // M10: Block applying stale/concurrent results when disconnected or another push/pull is running.
      if (statusRef.current !== 'connected' || pushingRef.current || pullInFlightCountRef.current > 0) return;
      if (result.resultPull === undefined || result.resultPull.projection.elements.size === 0) {
        showToastRef.current('Результат агента пуст — на холст нечего добавлять');
        return;
      }
      commitPulledResult(result.resultPull, mode, 'Результат агента', {
        syncEngineTrack: true,
        clearExtraOnReplace: mode === 'replace',
      });
    },
    [commitPulledResult, pullInFlightCountRef, pushingRef, showToastRef, statusRef],
  );

  const runAction = useCallback(
    async (
      actionClass: ScAddr | string,
      args: readonly (ScAddr | string)[],
      timeoutMs = 30_000,
      autoApply = true,
    ): Promise<ActionRunResult | null> => {
      const engine = engineRef.current;
      if (engine === null || statusRef.current !== 'connected') return null;
      const epoch = sessionEpochRef.current;
      if (autoApply) {
        clearLivePushTimer();
        pullInFlightCountRef.current++;
      }
      const releaseBusy = beginBusy('action');
      if (mountedRef.current) setLastError(null);
      try {
        // M2: Do not track/watch off-canvas results when autoApply is false; watch only upon manual apply.
        const result = await engine.runAction(actionClass, {
          args,
          timeoutMs,
          pullResult: true,
          watchResult: autoApply,
        });
        if (!isActiveSession(epoch)) return null;
        setLastActionResult(result);
        if (autoApply && result.resultPull !== undefined && result.resultPull.projection.elements.size > 0) {
          commitPulledResult(result.resultPull, 'merge', 'Результат агента', { syncEngineTrack: false });
        } else if (result.status === 'successfully') {
          showToastRef.current('Агент успешно завершил работу');
        } else if (result.status === 'with_error') {
          showToastRef.current('Агент завершился с ошибкой');
        } else {
          showToastRef.current('Агент завершил работу без результата');
        }
        return result;
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Ошибка запуска sc-агента');
        }
        return null;
      } finally {
        if (autoApply) pullInFlightCountRef.current = Math.max(0, pullInFlightCountRef.current - 1);
        releaseBusy();
      }
    },
    [
      beginBusy,
      clearLivePushTimer,
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      pullInFlightCountRef,
      sessionEpochRef,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  return {
    searchHits,
    searchQuery,
    lastTemplateSummary,
    actionClasses,
    actionClassesLoaded,
    lastActionResult,
    resetExplorerState,
    pullWorkspace,
    pullStructure,
    pullNeighborhood,
    searchKb,
    runTemplateSearch,
    refreshActionClasses,
    runAction,
    applyActionResult,
  };
}
