/*
 * OSTIS `sc-agent` Action Runner section inside the `sc-server` IDE panel:
 * discovers action classes from the connected KB, binds canvas selections as `rrel_1..rrel_3`,
 * runs race-free `ScAction` requests, displays completion status, and loads `nrel_result` onto canvas.
 */

import { useState } from 'react';
import { getDisplayIdtf, type ScgElement } from '../core/model.ts';
import type { ScAddr } from '../core/ostisBoundary.ts';
import { PlayIcon, RefreshIcon } from './icons.tsx';
import { formatActionStatusMeta, getHitDisplayLabel } from './ostisHelpers.ts';
import type { OstisSyncController } from './useOstisSync.ts';

interface OstisActionRunnerProps {
  readonly ostis: OstisSyncController;
  readonly selectedElement?: ScgElement;
}

interface ActionArgDraft {
  readonly raw: string;
  readonly label?: string;
}

function parseActionArg(raw: string): ScAddr | string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('@')) {
    const num = Number(trimmed.slice(1));
    if (Number.isInteger(num) && num > 0) return num;
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isInteger(num) && num > 0) return num;
  }
  return trimmed;
}

/** Interactive UI to select an OSTIS action class, pass `rrel_1..rrel_3` arguments, and inspect/load `nrel_result`. */
export function OstisActionRunner({ ostis, selectedElement }: OstisActionRunnerProps) {
  const [actionClassInput, setActionClassInput] = useState('');
  const [args, setArgs] = useState<readonly ActionArgDraft[]>([{ raw: '' }]);
  const [timeoutSec, setTimeoutSec] = useState('30');
  const [autoApplyResult, setAutoApplyResult] = useState(true);

  const isConnected = ostis.status === 'connected';
  const isBusy = ostis.busyAction !== null;
  const canUseSelected =
    selectedElement !== undefined &&
    selectedElement.kind !== 'bus' &&
    (selectedElement.scAddr !== undefined || selectedElement.systemIdtf.trim().length > 0);

  const updateArg = (index: number, raw: string, label?: string): void => {
    setArgs((prev) => prev.map((item, i) => (i === index ? { raw, ...(label !== undefined ? { label } : {}) } : item)));
  };

  const fillArgFromSelection = (index: number): void => {
    if (!canUseSelected || selectedElement === undefined) return;
    const raw = selectedElement.scAddr !== undefined ? `@${selectedElement.scAddr}` : selectedElement.systemIdtf.trim();
    const label = getDisplayIdtf(selectedElement) || selectedElement.systemIdtf || raw;
    updateArg(index, raw, label);
  };

  const handleRun = (e: React.FormEvent): void => {
    e.preventDefault();
    const target = parseActionArg(actionClassInput);
    if (!isConnected || target === null) return;
    const parsedArgs: (ScAddr | string)[] = [];
    for (const draft of args) {
      const parsed = parseActionArg(draft.raw);
      if (parsed !== null) parsedArgs.push(parsed);
    }
    const parsedSec = Number(timeoutSec);
    const timeoutMs = Number.isFinite(parsedSec) && parsedSec > 0 ? Math.round(parsedSec * 1000) : 30_000;
    void ostis.runAction(target, parsedArgs, timeoutMs, autoApplyResult);
  };

  const lastResult = ostis.lastActionResult;
  const statusMeta = lastResult !== null ? formatActionStatusMeta(lastResult.status) : null;
  const resultElementCount = lastResult?.resultPull?.projection.elements.size ?? 0;

  return (
    <section className="ostis-card" aria-label="Запуск sc-агентов">
      <div className="ostis-card-head">
        <span className="ostis-card-title">Запуск sc-агента</span>
        <button
          type="button"
          className="spec-mini-btn ostis-icon-label-btn"
          disabled={!isConnected || isBusy}
          title="Загрузить список доступных классов действий из базы знаний"
          onClick={() => void ostis.refreshActionClasses()}
        >
          <RefreshIcon />
          <span>Список</span>
        </button>
      </div>

      <p className="ostis-help-text">
        Выберите действие на сервере, укажите до 3 входных узлов (<code className="field-code">rrel_1..3</code>) и
        получите результат прямо на холст без сдвига вашей схемы.
      </p>

      <form className="ostis-form" onSubmit={handleRun}>
        {ostis.actionClasses.length > 0 && (
          <label className="field">
            <span>Доступные классы действий в БЗ</span>
            <select
              value={
                ostis.actionClasses.some((c) => c.systemIdtf === actionClassInput || `@${c.addr}` === actionClassInput)
                  ? actionClassInput
                  : ''
              }
              disabled={!isConnected}
              onChange={(e) => {
                if (e.target.value) setActionClassInput(e.target.value);
              }}
            >
              <option value="">— Выберите из списка ({ostis.actionClasses.length}) —</option>
              {ostis.actionClasses.map((cls) => {
                const value = cls.systemIdtf.length > 0 ? cls.systemIdtf : `@${cls.addr}`;
                return (
                  <option key={cls.addr} value={value}>
                    {getHitDisplayLabel(cls)}
                    {cls.systemIdtf.length > 0 ? ` (${cls.systemIdtf})` : ''}
                  </option>
                );
              })}
            </select>
          </label>
        )}

        <label className="field">
          <span className="field-head">
            <span>Класс действия (system_idtf или @addr)</span>
            <code className="field-code">action</code>
          </span>
          <input
            type="text"
            value={actionClassInput}
            disabled={!isConnected}
            placeholder="Например: action_search_..."
            onChange={(e) => setActionClassInput(e.target.value)}
          />
        </label>

        <div className="ostis-args-block">
          <div className="field-head">
            <span className="ostis-sub-label">Аргументы действия</span>
            {args.length < 3 && (
              <button
                type="button"
                className="link-btn"
                disabled={!isConnected}
                onClick={() => setArgs((prev) => [...prev, { raw: '' }])}
              >
                + Добавить rrel_{args.length + 1}
              </button>
            )}
          </div>

          {args.map((arg, index) => (
            <div key={index} className="ostis-arg-row">
              <code className="field-code">rrel_{index + 1}</code>
              <input
                type="text"
                className="ostis-input"
                value={arg.raw}
                disabled={!isConnected}
                placeholder="system_idtf или @scAddr"
                aria-label={`Аргумент rrel_${index + 1}`}
                onChange={(e) => updateArg(index, e.target.value)}
              />
              <button
                type="button"
                className="spec-mini-btn"
                disabled={!isConnected || !canUseSelected}
                title={
                  canUseSelected
                    ? 'Подставить выбранный на холсте элемент'
                    : 'Выберите на холсте узел с @scAddr или system_idtf'
                }
                onClick={() => fillArgFromSelection(index)}
              >
                С холста
              </button>
              {args.length > 1 && (
                <button
                  type="button"
                  className="icon-btn small"
                  aria-label={`Удалить аргумент rrel_${index + 1}`}
                  onClick={() => setArgs((prev) => prev.filter((_, i) => i !== index))}
                >
                  ✕
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="ostis-inline-meta">
          <label className="menu-inline-check">
            <input type="checkbox" checked={autoApplyResult} onChange={(e) => setAutoApplyResult(e.target.checked)} />
            <span>Сразу добавить результат на холст</span>
          </label>
          <label className="ostis-timeout-field" title="Максимальное время ожидания ответа агента (в секундах)">
            <span>Таймаут, с</span>
            <input
              type="number"
              min={1}
              max={300}
              value={timeoutSec}
              disabled={!isConnected}
              onChange={(e) => setTimeoutSec(e.target.value)}
            />
          </label>
        </div>

        <button
          type="submit"
          className="primary-btn ostis-icon-label-btn"
          disabled={!isConnected || isBusy || actionClassInput.trim().length === 0}
        >
          <PlayIcon />
          <span>{ostis.busyAction === 'action' ? 'Выполнение агента…' : 'Запустить агент'}</span>
        </button>
      </form>

      {lastResult !== null && statusMeta !== null && (
        <div className={`ostis-result-box tone-${statusMeta.tone}`} role="status">
          <div className="ostis-card-head">
            <strong>{statusMeta.label}</strong>
            <span className="ostis-addr-sub">@{lastResult.actionAddr}</span>
          </div>
          <div className="ostis-field-hint">
            {lastResult.resultAddr !== null
              ? `Структура результата: @${lastResult.resultAddr} (элементов: ${resultElementCount})`
              : 'Агент не вернул структуру nrel_result.'}
          </div>
          {lastResult.resultPull !== undefined && resultElementCount > 0 && (
            <div className="ostis-btn-row">
              <button
                type="button"
                className="spec-mini-btn accent"
                onClick={() => ostis.applyActionResult(lastResult, 'merge')}
              >
                Добавить на холст
              </button>
              <button
                type="button"
                className="spec-mini-btn"
                onClick={() => ostis.applyActionResult(lastResult, 'replace')}
              >
                Открыть отдельно
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
