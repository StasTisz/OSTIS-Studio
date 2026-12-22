/*
 * Connection & synchronization card inside the `sc-server` IDE panel:
 * server URL, workspace container, Connect/Disconnect, Manual vs Live Auto-Sync switch,
 * Push (`+N ~M -K`) / Pull actions, beginner Docker quickstart, and Mixed Content diagnostics.
 */

import { useState } from 'react';
import { isValidWireSystemIdtf } from '../ostis/index.ts';
import { detectMixedContentWarning } from './browserWebSocket.ts';
import { formatConnectionStatusLabel, formatDeltaBadge, formatSyncTime } from './ostisHelpers.ts';
import type { OstisSyncController } from './useOstisSync.ts';

const DOCKER_START_CMD = 'docker compose -f docker/docker-compose.ostis.yml up -d';

interface OstisConnectionCardProps {
  readonly ostis: OstisSyncController;
  readonly onToast: (msg: string) => void;
}

/** Server connection settings, synchronization controls, and friendly error/setup guidance. */
export function OstisConnectionCard({ ostis, onToast }: OstisConnectionCardProps) {
  const [guideOpen, setGuideOpen] = useState(false);
  const pullMode = ostis.drafts.pullMode;
  const setPullMode = (next: 'replace' | 'merge'): void => ostis.updateDrafts({ pullMode: next });

  const isConnected = ostis.status === 'connected';
  const isConnectingOrReconnecting = ostis.status === 'connecting' || ostis.status === 'reconnecting';
  const isBusy = ostis.busyAction !== null;
  const deltaBadge = formatDeltaBadge(ostis.pendingDelta);
  const mixedWarning = detectMixedContentWarning(ostis.endpointUrl);
  const trimmedWs = ostis.workspaceIdtf.trim();
  const workspaceInvalid = trimmedWs.length > 0 && !isValidWireSystemIdtf(trimmedWs);

  const handleCopyDockerCmd = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(DOCKER_START_CMD);
      onToast('Команда запуска Docker скопирована');
    } catch {
      onToast('Не удалось скопировать команду');
    }
  };

  const handleConnectSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!isConnected && !isConnectingOrReconnecting && !isBusy && !workspaceInvalid) {
      void ostis.connect();
    }
  };

  return (
    <section className="ostis-card" aria-label="Подключение к базе знаний">
      <div className="ostis-card-head">
        <div className="ostis-status-row">
          <span className={`ostis-dot ostis-dot-${ostis.status}`} aria-hidden="true" />
          <span className="ostis-card-title">{formatConnectionStatusLabel(ostis.status)}</span>
        </div>
        {isConnected && (
          <span className="ostis-chip" title="Количество элементов холста, привязанных к памяти sc-memory">
            Привязано: {ostis.boundCount}
          </span>
        )}
      </div>

      <p className="ostis-help-text">
        Прямое подключение к серверу базы знаний <code className="field-code">sc-server</code>. Без подключения редактор
        полностью работает автономно.
      </p>

      <form className="ostis-form" onSubmit={handleConnectSubmit}>
        <label className="field">
          <span className="field-head">
            <span>Адрес сервера (WebSocket)</span>
            <code className="field-code">:8090</code>
          </span>
          <input
            type="text"
            value={ostis.endpointUrl}
            disabled={isConnected || isConnectingOrReconnecting || ostis.busyAction === 'connect'}
            placeholder="ws://localhost:8090"
            onChange={(e) => ostis.setEndpointUrl(e.target.value)}
          />
        </label>

        <label className="field">
          <span className="field-head">
            <span>Рабочая область в БЗ</span>
            <code className="field-code">sc_node_structure</code>
          </span>
          <input
            type="text"
            value={ostis.workspaceIdtf}
            placeholder="ostis_studio_workspace"
            aria-invalid={workspaceInvalid || undefined}
            onChange={(e) => ostis.setWorkspaceIdtf(e.target.value)}
          />
          {workspaceInvalid ? (
            <span className="ostis-field-error" role="alert">
              Допустимы только латинские буквы, цифры и «_» (пустое поле использует ostis_studio_workspace).
            </span>
          ) : (
            <span className="ostis-field-hint">
              Контейнер, в который сохраняются новые узлы с холста и откуда они загружаются одной кнопкой.
            </span>
          )}
        </label>

        <div className="ostis-btn-row">
          {!isConnected && !isConnectingOrReconnecting ? (
            <button type="submit" className="primary-btn ostis-btn-grow" disabled={isBusy || workspaceInvalid}>
              {ostis.busyAction === 'connect' ? 'Подключение…' : 'Подключиться к БЗ'}
            </button>
          ) : (
            <button
              type="button"
              className="secondary-btn ostis-btn-grow"
              disabled={ostis.busyAction === 'disconnect'}
              onClick={() => void ostis.disconnect()}
            >
              {ostis.busyAction === 'disconnect'
                ? 'Отключение…'
                : isConnectingOrReconnecting
                  ? 'Остановить подключение'
                  : 'Отключиться'}
            </button>
          )}
        </div>
      </form>

      {mixedWarning !== null && (
        <div className="warnings-box ostis-diag-box" role="note">
          <strong>Подсказка для HTTPS / планшета</strong>
          <p>{mixedWarning}</p>
        </div>
      )}

      {ostis.lastError !== null && (
        <div className="ostis-error-box" role="alert">
          <div className="ostis-error-head">
            <strong>{ostis.lastError.title}</strong>
            <button
              type="button"
              className="link-btn"
              aria-label="Скрыть сообщение об ошибке"
              onClick={ostis.clearError}
            >
              Скрыть
            </button>
          </div>
          <div className="ostis-error-details">{ostis.lastError.details}</div>
          {ostis.lastError.tip !== undefined && <div className="ostis-error-tip">{ostis.lastError.tip}</div>}
        </div>
      )}

      {isConnected && (
        <>
          <div className="divider" />
          <div className="ostis-sync-mode-row">
            <div>
              <div className="ostis-label-strong">Режим синхронизации</div>
              <div className="ostis-field-hint">
                {ostis.syncMode === 'manual'
                  ? 'Правки копятся локально, отправка по кнопке'
                  : 'Изменения автоматически отправляются в БЗ'}
              </div>
            </div>
            <div className="seg-group" role="group" aria-label="Режим синхронизации">
              <button
                type="button"
                className={`seg-btn ${ostis.syncMode === 'manual' ? 'active' : ''}`}
                aria-pressed={ostis.syncMode === 'manual'}
                onClick={() => ostis.setSyncMode('manual')}
              >
                Вручную
              </button>
              <button
                type="button"
                className={`seg-btn ${ostis.syncMode === 'live' ? 'active' : ''}`}
                aria-pressed={ostis.syncMode === 'live'}
                onClick={() => ostis.setSyncMode('live')}
              >
                Live
              </button>
            </div>
          </div>

          <div className="ostis-btn-row">
            <button
              type="button"
              className="primary-btn ostis-btn-grow"
              disabled={isBusy || workspaceInvalid || ostis.pendingDelta.total === 0}
              onClick={() => void ostis.pushNow()}
            >
              {ostis.busyAction === 'push'
                ? 'Отправка…'
                : deltaBadge.length > 0
                  ? `Отправить (${deltaBadge})`
                  : 'Синхронизировано'}
            </button>
            <button
              type="button"
              className="secondary-btn"
              disabled={isBusy || workspaceInvalid}
              title="Загрузить содержимое рабочей области с сервера на холст"
              onClick={() => void ostis.pullWorkspace(pullMode)}
            >
              {ostis.busyAction === 'pull' ? 'Загрузка…' : 'Загрузить'}
            </button>
          </div>

          <div className="ostis-inline-meta">
            <span>
              {ostis.pendingDelta.total === 0
                ? 'Нет неотправленных локальных изменений'
                : `Локальных изменений: ${deltaBadge}`}
            </span>
            <label className="menu-inline-check" title="Добавлять к текущему графу или заменять холст при загрузке">
              <input
                type="checkbox"
                checked={pullMode === 'merge'}
                onChange={(e) => setPullMode(e.target.checked ? 'merge' : 'replace')}
              />
              <span>Добавлять</span>
            </label>
          </div>

          {ostis.lastSyncedAt !== null && (
            <div className="ostis-sync-time">Синхронизировано в {formatSyncTime(ostis.lastSyncedAt)}</div>
          )}
        </>
      )}

      {!isConnected && (
        <div className="ostis-quickstart">
          <button type="button" className="link-btn" aria-expanded={guideOpen} onClick={() => setGuideOpen((v) => !v)}>
            {guideOpen ? '▾ Скрыть инструкцию запуска сервера' : '▸ Как запустить локальный sc-server?'}
          </button>
          {guideOpen && (
            <div className="ostis-quickstart-body">
              <p>1. Запустите готовый Docker-стенд OSTIS 0.10 в корне проекта:</p>
              <div className="ostis-cmd-box">
                <code>{DOCKER_START_CMD}</code>
                <button type="button" className="spec-mini-btn" onClick={() => void handleCopyDockerCmd()}>
                  Копировать
                </button>
              </div>
              <p>2. Нажмите «Подключиться к БЗ» и откройте раздел «Поиск БЗ» или загрузите рабочую область.</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
