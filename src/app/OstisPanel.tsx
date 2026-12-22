/*
 * Main `sc-server` Knowledge Base workbench tab hosted inside the right IDE side panel.
 * Combines compact IDE section navigation (Connection, KB Explorer, Agents) so beginners
 * and power users can switch cleanly without losing sight of server status.
 */

import type { ScgElement } from '../core/model.ts';
import { isValidWireSystemIdtf } from '../ostis/index.ts';
import { formatConnectionStatusLabel, formatDeltaBadge, resolveEffectiveWorkspaceIdtf } from './ostisHelpers.ts';
import { OstisActionRunner } from './OstisActionRunner.tsx';
import { OstisConnectionCard } from './OstisConnectionCard.tsx';
import { OstisExplorerSection } from './OstisExplorerSection.tsx';
import type { OstisSyncController } from './useOstisSync.ts';

interface OstisPanelProps {
  readonly ostis: OstisSyncController;
  readonly selectedElement?: ScgElement;
  readonly onToast: (msg: string) => void;
}

/** Right-panel IDE tab for live `sc-server` synchronization, KB exploration, templates, and sc-agents. */
export function OstisPanel({ ostis, selectedElement, onToast }: OstisPanelProps) {
  const subView = ostis.drafts.subView;
  const setSubView = (next: typeof subView): void => ostis.updateDrafts({ subView: next });
  const deltaBadge = formatDeltaBadge(ostis.pendingDelta);
  const trimmedWs = ostis.workspaceIdtf.trim();
  const workspaceInvalid = trimmedWs.length > 0 && !isValidWireSystemIdtf(trimmedWs);
  const effectiveWorkspace = resolveEffectiveWorkspaceIdtf(ostis.workspaceIdtf);
  const selectedSystemIdtf =
    selectedElement !== undefined && selectedElement.kind !== 'bus' && selectedElement.systemIdtf.trim().length > 0
      ? selectedElement.systemIdtf.trim()
      : undefined;

  return (
    <div className="panel-body ostis-panel">
      <div className="ostis-subnav" role="tablist" aria-label="Разделы панели базы знаний">
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'all'}
          className={`ostis-subtab ${subView === 'all' ? 'active' : ''}`}
          onClick={() => setSubView('all')}
        >
          Всё
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'connection'}
          className={`ostis-subtab ${subView === 'connection' ? 'active' : ''}`}
          onClick={() => setSubView('connection')}
        >
          Сервер
          <span className={`ostis-dot ostis-dot-${ostis.status}`} aria-hidden="true" />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'explorer'}
          className={`ostis-subtab ${subView === 'explorer' ? 'active' : ''}`}
          onClick={() => setSubView('explorer')}
        >
          Поиск БЗ
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'actions'}
          className={`ostis-subtab ${subView === 'actions' ? 'active' : ''}`}
          onClick={() => setSubView('actions')}
        >
          Агенты
        </button>
      </div>

      {subView !== 'all' && subView !== 'connection' && (
        <div className="ostis-mini-status">
          <div className="ostis-status-row">
            <span className={`ostis-dot ostis-dot-${ostis.status}`} aria-hidden="true" />
            <span>{formatConnectionStatusLabel(ostis.status)}</span>
            {ostis.status === 'connected' && <code className="ostis-mono-sub">{effectiveWorkspace}</code>}
          </div>
          {ostis.status === 'connected' && deltaBadge.length > 0 && (
            <button
              type="button"
              className="spec-mini-btn accent"
              disabled={ostis.busyAction !== null || workspaceInvalid}
              title={workspaceInvalid ? 'Исправьте имя рабочей области во вкладке «Сервер»' : undefined}
              onClick={() => void ostis.pushNow()}
            >
              Отправить {deltaBadge}
            </button>
          )}
        </div>
      )}

      {(subView === 'all' || subView === 'connection') && <OstisConnectionCard ostis={ostis} onToast={onToast} />}
      {(subView === 'all' || subView === 'explorer') && (
        <OstisExplorerSection ostis={ostis} {...(selectedSystemIdtf !== undefined ? { selectedSystemIdtf } : {})} />
      )}
      {(subView === 'all' || subView === 'actions') && (
        <OstisActionRunner ostis={ostis} {...(selectedElement !== undefined ? { selectedElement } : {})} />
      )}
    </div>
  );
}
