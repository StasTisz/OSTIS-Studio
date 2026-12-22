/*
 * Types and KB/template/action operation callbacks extracted from `useOstisSync.ts`
 * so every `src/app/` module stays well under `<= 500 LOC`.
 */

import { useCallback, useState } from 'react';
import {
  DEFAULT_WORKSPACE_IDTF,
  type ScAddr,
  type ScConnectionStatus,
  type ScSyncMode,
} from '../core/ostisBoundary.ts';
import type {
  ActionClassInfo,
  ActionRunResult,
  KbSearchHit,
  OstisScheduler,
  OstisSyncEngine,
  PullResult,
  WebSocketFactory,
} from '../ostis/index.ts';
import { formatOstisErrorHint, type OstisErrorHint, type PendingDeltaSummary } from './ostisHelpers.ts';

/** Active async operation indicator for `OstisPanel` buttons and progress states. */
export type OstisBusyAction = 'connect' | 'disconnect' | 'push' | 'pull' | 'search' | 'template' | 'action';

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
  readonly initialEndpointUrl?: string;
  readonly initialWorkspaceIdtf?: string;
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
  readonly setBusyAction: React.Dispatch<React.SetStateAction<OstisBusyAction | null>>;
  readonly setLastError: React.Dispatch<React.SetStateAction<OstisErrorHint | null>>;
  readonly commitPulledResult: (result: PullResult, mode: 'merge' | 'replace', toastLabel: string) => void;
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
    setBusyAction,
    setLastError,
    commitPulledResult,
  } = host;

  const [searchHits, setSearchHits] = useState<readonly KbSearchHit[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [lastTemplateSummary, setLastTemplateSummary] = useState<TemplateSearchSummary | null>(null);
  const [actionClasses, setActionClasses] = useState<readonly ActionClassInfo[]>([]);
  const [actionClassesLoaded, setActionClassesLoaded] = useState(false);
  const [lastActionResult, setLastActionResult] = useState<ActionRunResult | null>(null);

  const isActiveSession = useCallback(
    (epoch: number): boolean =>
      mountedRef.current && epoch === sessionEpochRef.current && statusRef.current === 'connected',
    [mountedRef, sessionEpochRef, statusRef],
  );

  const resetExplorerState = useCallback((): void => {
    setSearchHits([]);
    setSearchQuery('');
    setLastTemplateSummary(null);
    setActionClasses([]);
    setActionClassesLoaded(false);
    setLastActionResult(null);
  }, []);

  const pullStructure = useCallback(
    async (addrOrIdtf: ScAddr | string, mode: 'merge' | 'replace' = 'replace'): Promise<boolean> => {
      const engine = engineRef.current;
      if (engine === null || statusRef.current !== 'connected') return false;
      const epoch = sessionEpochRef.current;
      if (mountedRef.current) {
        setBusyAction('pull');
        setLastError(null);
      }
      try {
        const result = await engine.pullStructure(addrOrIdtf);
        if (!isActiveSession(epoch)) return false;
        const label =
          typeof addrOrIdtf === 'string' ? `Загружена область «${addrOrIdtf}»` : `Загружена структура @${addrOrIdtf}`;
        commitPulledResult(result, mode, label);
        return true;
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Не удалось загрузить структуру из БЗ');
        }
        return false;
      } finally {
        if (mountedRef.current) setBusyAction((cur) => (cur === 'pull' ? null : cur));
      }
    },
    [
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      sessionEpochRef,
      setBusyAction,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  const pullWorkspace = useCallback(
    (mode: 'merge' | 'replace' = 'replace'): Promise<boolean> => {
      const target = workspaceIdtfRef.current.trim() || DEFAULT_WORKSPACE_IDTF;
      return pullStructure(target, mode);
    },
    [pullStructure, workspaceIdtfRef],
  );

  const pullNeighborhood = useCallback(
    async (addrOrIdtf: ScAddr | string, maxEdges = 100, mode: 'merge' | 'replace' = 'merge'): Promise<boolean> => {
      const engine = engineRef.current;
      if (engine === null || statusRef.current !== 'connected') return false;
      const epoch = sessionEpochRef.current;
      if (mountedRef.current) {
        setBusyAction('pull');
        setLastError(null);
      }
      try {
        const result = await engine.pullNeighborhood(addrOrIdtf, { maxEdges });
        if (!isActiveSession(epoch)) return false;
        const label = typeof addrOrIdtf === 'string' ? `Окрестность «${addrOrIdtf}»` : `Окрестность @${addrOrIdtf}`;
        commitPulledResult(result, mode, label);
        return true;
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Не удалось загрузить окрестность узла');
        }
        return false;
      } finally {
        if (mountedRef.current) setBusyAction((cur) => (cur === 'pull' ? null : cur));
      }
    },
    [
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      sessionEpochRef,
      setBusyAction,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  const searchKb = useCallback(
    async (query: string): Promise<void> => {
      const engine = engineRef.current;
      const trimmed = query.trim();
      if (mountedRef.current) setSearchQuery(query);
      if (engine === null || statusRef.current !== 'connected') return;
      if (trimmed.length === 0) {
        if (mountedRef.current) setSearchHits([]);
        return;
      }
      const epoch = sessionEpochRef.current;
      if (mountedRef.current) {
        setBusyAction('search');
        setLastError(null);
      }
      try {
        const hits = await engine.searchByText(trimmed, { limit: 25 });
        if (isActiveSession(epoch)) setSearchHits(hits);
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
        }
      } finally {
        if (mountedRef.current) setBusyAction((cur) => (cur === 'search' ? null : cur));
      }
    },
    [endpointUrlRef, engineRef, isActiveSession, mountedRef, sessionEpochRef, setBusyAction, setLastError, statusRef],
  );

  const runTemplateSearch = useCallback(
    async (scs: string, mode: 'merge' | 'replace' = 'merge'): Promise<void> => {
      const engine = engineRef.current;
      const trimmed = scs.trim();
      if (engine === null || statusRef.current !== 'connected' || trimmed.length === 0) return;
      const epoch = sessionEpochRef.current;
      if (mountedRef.current) {
        setBusyAction('template');
        setLastError(null);
      }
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
        commitPulledResult(result, mode, `Шаблон (${result.matches.length} совп.)`);
      } catch (err) {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
          showToastRef.current('Ошибка поиска по SCs-шаблону');
        }
      } finally {
        if (mountedRef.current) setBusyAction((cur) => (cur === 'template' ? null : cur));
      }
    },
    [
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      sessionEpochRef,
      setBusyAction,
      setLastError,
      showToastRef,
      statusRef,
    ],
  );

  const refreshActionClasses = useCallback(async (): Promise<void> => {
    const engine = engineRef.current;
    if (engine === null || statusRef.current !== 'connected') return;
    const epoch = sessionEpochRef.current;
    try {
      const list = await engine.listActionClasses({ limit: 64 });
      if (isActiveSession(epoch)) {
        setActionClasses(list);
        setActionClassesLoaded(true);
      }
    } catch (err) {
      if (mountedRef.current && epoch === sessionEpochRef.current) {
        setLastError(formatOstisErrorHint(err, endpointUrlRef.current));
      }
    }
  }, [endpointUrlRef, engineRef, isActiveSession, mountedRef, sessionEpochRef, setLastError, statusRef]);

  const applyActionResult = useCallback(
    (result: ActionRunResult, mode: 'merge' | 'replace' = 'merge'): void => {
      if (result.resultPull === undefined || result.resultPull.projection.elements.size === 0) {
        showToastRef.current('Результат агента пуст — на холст нечего добавлять');
        return;
      }
      commitPulledResult(result.resultPull, mode, 'Результат агента');
    },
    [commitPulledResult, showToastRef],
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
      if (mountedRef.current) {
        setBusyAction('action');
        setLastError(null);
      }
      try {
        const result = await engine.runAction(actionClass, { args, timeoutMs, pullResult: true });
        if (!isActiveSession(epoch)) return null;
        setLastActionResult(result);
        if (autoApply && result.resultPull !== undefined && result.resultPull.projection.elements.size > 0) {
          commitPulledResult(result.resultPull, 'merge', 'Результат агента');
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
        if (mountedRef.current) setBusyAction((cur) => (cur === 'action' ? null : cur));
      }
    },
    [
      commitPulledResult,
      endpointUrlRef,
      engineRef,
      isActiveSession,
      mountedRef,
      sessionEpochRef,
      setBusyAction,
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
