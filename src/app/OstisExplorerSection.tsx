/*
 * Knowledge Base Explorer & SCs `ScTemplate` search section inside the `sc-server` IDE panel.
 * Replaces legacy `sc-web` search with plain-Russian labels, bounded 1-hop neighborhood loading,
 * full structure loading, and 3 beginner-friendly SCs template presets.
 */

import { ScType } from '../core/types.ts';
import { SearchIcon } from './icons.tsx';
import { formatHitTypeBadge, getHitDisplayLabel, TEMPLATE_PRESETS } from './ostisHelpers.ts';
import type { OstisSyncController } from './useOstisSync.ts';

interface OstisExplorerSectionProps {
  readonly ostis: OstisSyncController;
  readonly selectedSystemIdtf?: string;
}

/** Interactive KB search (`system_idtf` + `nrel_main_idtf`) and collapsible SCs `ScTemplate` search. */
export function OstisExplorerSection({ ostis, selectedSystemIdtf }: OstisExplorerSectionProps) {
  const { queryInput, loadMode, templateOpen, templateScs } = ostis.drafts;
  const setQueryInput = (next: string): void => ostis.updateDrafts({ queryInput: next });
  const setLoadMode = (next: 'merge' | 'replace'): void => ostis.updateDrafts({ loadMode: next });
  const setTemplateOpen = (updater: (v: boolean) => boolean): void =>
    ostis.updateDrafts((prev) => ({ ...prev, templateOpen: updater(prev.templateOpen) }));
  const setTemplateScs = (next: string): void => ostis.updateDrafts({ templateScs: next });

  const isConnected = ostis.status === 'connected';
  const isBusy = ostis.busyAction !== null;

  const handleSearchSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!isConnected || queryInput.trim().length === 0) return;
    void ostis.searchKb(queryInput);
  };

  return (
    <section className="ostis-card" aria-label="Обзор базы знаний и поиск">
      <div className="ostis-card-head">
        <span className="ostis-card-title">Обзор базы знаний</span>
        <div className="seg-group" role="group" aria-label="Способ добавления на холст">
          <button
            type="button"
            className={`seg-btn ${loadMode === 'merge' ? 'active' : ''}`}
            aria-pressed={loadMode === 'merge'}
            title="Добавить новые узлы рядом, не сдвигая уже нарисованное"
            onClick={() => setLoadMode('merge')}
          >
            Добавить
          </button>
          <button
            type="button"
            className={`seg-btn ${loadMode === 'replace' ? 'active' : ''}`}
            aria-pressed={loadMode === 'replace'}
            title="Заменить текущий холст загруженным фрагментом"
            onClick={() => setLoadMode('replace')}
          >
            Заменить
          </button>
        </div>
      </div>

      <p className="ostis-help-text">
        Ищите понятия по русскому/английскому названию или системному ID и выгружайте их связи на холст.
      </p>

      <form className="ostis-search-row" onSubmit={handleSearchSubmit}>
        <input
          type="text"
          className="ostis-input"
          value={queryInput}
          disabled={!isConnected}
          placeholder="Например: OSTIS, База знаний, action…"
          aria-label="Поиск понятий в базе знаний"
          onChange={(e) => setQueryInput(e.target.value)}
        />
        <button
          type="submit"
          className="primary-btn ostis-search-btn"
          disabled={!isConnected || isBusy || queryInput.trim().length === 0}
        >
          <SearchIcon />
          <span>{ostis.busyAction === 'search' ? '…' : 'Найти'}</span>
        </button>
      </form>

      {!isConnected ? (
        <div className="ostis-empty-hint">Подключитесь к серверу, чтобы искать понятия и загружать графы из БЗ.</div>
      ) : ostis.searchHits.length > 0 ? (
        <ul className="ostis-hit-list" aria-label="Результаты поиска в БЗ">
          {ostis.searchHits.map((hit) => {
            const isStructure = ScType.from(hit.scType).isStructure();
            const label = getHitDisplayLabel(hit);
            return (
              <li key={hit.addr} className="ostis-hit-item">
                <div className="ostis-hit-main">
                  <div className="ostis-hit-title" title={label}>
                    {label}
                  </div>
                  <div className="ostis-hit-sub">
                    <span className="ostis-type-pill">{formatHitTypeBadge(hit.scType)}</span>
                    {hit.systemIdtf.length > 0 && <code className="ostis-mono-sub">{hit.systemIdtf}</code>}
                    <span className="ostis-addr-sub">@{hit.addr}</span>
                  </div>
                </div>
                <div className="ostis-hit-actions">
                  {isStructure && (
                    <button
                      type="button"
                      className="spec-mini-btn accent"
                      disabled={isBusy}
                      title="Загрузить всю структуру (контур) на холст"
                      onClick={() => void ostis.pullStructure(hit.addr, loadMode)}
                    >
                      Структура
                    </button>
                  )}
                  <button
                    type="button"
                    className="spec-mini-btn"
                    disabled={isBusy}
                    title="Загрузить ближайшие связи узла (1-hop, до 100 дуг)"
                    onClick={() => void ostis.pullNeighborhood(hit.addr, 100, loadMode)}
                  >
                    Окрестность
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : ostis.searchQuery.trim().length > 0 && ostis.busyAction !== 'search' ? (
        <div className="ostis-empty-hint">По запросу «{ostis.searchQuery.trim()}» ничего не найдено.</div>
      ) : null}

      <div className="divider" />

      <div className="ostis-collapsible">
        <button
          type="button"
          className="ostis-collapse-btn"
          aria-expanded={templateOpen}
          onClick={() => setTemplateOpen((v) => !v)}
        >
          <span>{templateOpen ? '▾' : '▸'} Поиск по шаблону (SCs / ScTemplate)</span>
        </button>

        {templateOpen && (
          <div className="ostis-template-box">
            <p className="ostis-field-hint">
              Выберите готовый пресет или введите свой шаблон с переменными (<code className="field-code">_x</code>,{' '}
              <code className="field-code">_-&gt;</code>) — совпадения добавятся на холст.
            </p>
            <div className="ostis-preset-row">
              {TEMPLATE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="spec-mini-btn"
                  title={preset.description}
                  onClick={() => setTemplateScs(preset.buildScs(ostis.workspaceIdtf, selectedSystemIdtf))}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {selectedSystemIdtf === undefined && (
              <div className="ostis-field-hint">
                Подсказка: выделите узел с <code className="field-code">system_idtf</code> на холсте, чтобы подставить
                его в пресет «Входящие связи» (иначе используется рабочая область).
              </div>
            )}
            <label className="field">
              <span>Текст SCs-шаблона</span>
              <textarea
                rows={3}
                className="ostis-mono-textarea"
                value={templateScs}
                disabled={!isConnected}
                placeholder="ostis_studio_workspace _-> _el;;"
                onChange={(e) => setTemplateScs(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="primary-btn"
              disabled={!isConnected || isBusy || templateScs.trim().length === 0}
              onClick={() => void ostis.runTemplateSearch(templateScs, loadMode)}
            >
              {ostis.busyAction === 'template' ? 'Поиск по шаблону…' : 'Выполнить поиск по шаблону'}
            </button>
            {ostis.lastTemplateSummary !== null && (
              <div className="ostis-field-hint">
                Последний запрос: совпадений {ostis.lastTemplateSummary.matchCount}, элементов{' '}
                {ostis.lastTemplateSummary.elementCount}
                {ostis.lastTemplateSummary.truncated ? ' (ограничено лимитом)' : ''}.
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
