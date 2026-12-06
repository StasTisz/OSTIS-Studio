import { useCallback, useMemo, useRef, useState } from 'react';
import {
  ReversePairCommand,
  SetContentCommand,
  SetMainIdtfCommand,
  SetNodeTypeCommand,
  SetPairTypeCommand,
  SetSystemIdtfCommand,
} from '../core/commands.ts';
import { isLegacyTemporalFuzzyPair, type ScgContentKind, type ScgElement } from '../core/model.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010, ScType } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { isScsIdtfConst, isValidScsSystemIdtf, SCS_RESERVED_KEYNODES } from '../serialization/scs/mapping.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES } from '../serialization/scs/write.ts';
import { ELEMENT_KIND_LABELS, getNodeTypeLabel, getPairTypeLabel } from './labels.ts';
import { ScsPreviewTab } from './ScsPreviewTab.tsx';
import { SpecTab } from './SpecTab.tsx';

export type RightPanelTab = 'inspector' | 'scs' | 'spec';

interface InspectorPanelProps {
  readonly controller: EditorController;
  readonly theme: RenderTheme;
  readonly activeTab: RightPanelTab;
  readonly width?: number;
  readonly onResize?: (width: number) => void;
  readonly onChangeTab: (tab: RightPanelTab) => void;
  readonly onClose: () => void;
  readonly onDownloadScs: (text: string) => void;
  readonly onLoadScsExample?: (scsText: string, fileName: string) => void;
  readonly mapStandardKeynodes?: boolean;
  readonly onToggleMapStandardKeynodes?: () => void;
  readonly onToast: (msg: string) => void;
}

const CONTENT_KINDS: readonly { readonly value: ScgContentKind; readonly label: string }[] = [
  { value: 'empty', label: 'Нет содержимого' },
  { value: 'string', label: 'Строка ([...])' },
  { value: 'url', label: 'Ссылка URL ("...")' },
  { value: 'int', label: 'Целое число' },
  { value: 'real', label: 'Вещественное число' },
];

const LINK_TYPE_OPTIONS: readonly number[] = [
  ScType.ConstNodeLink.value,
  ScType.VarNodeLink.value,
  ScType.ConstNodeLinkClass.value,
  ScType.VarNodeLinkClass.value,
];

function validateSystemIdtfForElement(el: ScgElement): string | null {
  if (el.systemIdtf === '') return null;
  if (/[\u0400-\u04FF]/.test(el.systemIdtf)) {
    return 'Кириллица синтаксически запрещена в ID_SYSTEM (OSTIS 0.10 допускает только [a-zA-Z0-9_.]). Задайте английский system_idtf, а русское имя укажите в nrel_main_idtf (lang_ru) ниже.';
  }
  if (!isValidScsSystemIdtf(el.systemIdtf)) {
    return 'Допустимы только латинские буквы, цифры, «_» и точка (формат ID_SYSTEM)';
  }
  if (SCS_RESERVED_KEYNODES.has(el.systemIdtf)) {
    return 'Зарезервированный ключевой узел SCs';
  }
  if (el.kind === 'contour') {
    if (!isScsIdtfConst(el.systemIdtf)) return 'Контур константен — системный ID не должен начинаться с «_»';
  } else if (el.kind === 'node') {
    const t = ScType.from(el.scType);
    if (t.isVar() && isScsIdtfConst(el.systemIdtf)) {
      return 'У переменного узла системный ID должен начинаться с «_»';
    }
    if (t.isConst() && !isScsIdtfConst(el.systemIdtf)) {
      return 'У константного узла системный ID не должен начинаться с «_»';
    }
  }
  return null;
}

export function InspectorPanel({
  controller,
  theme,
  activeTab,
  width,
  onResize,
  onChangeTab,
  onClose,
  onDownloadScs,
  onLoadScsExample,
  mapStandardKeynodes = DEFAULT_MAP_STANDARD_KEYNODES,
  onToggleMapStandardKeynodes,
  onToast,
}: InspectorPanelProps) {
  const [resizing, setResizing] = useState(false);
  const activeResizePointerRef = useRef<number | null>(null);
  // Focus sessions: typing inside one session coalesces into a single undo step.
  const [idtfSession, setIdtfSession] = useState(0);
  const [contentSession, setContentSession] = useState(0);

  const clampPanelWidth = (raw: number): number => {
    const maxW = Math.max(300, window.innerWidth - 52);
    return Math.min(maxW, Math.max(260, Math.round(raw)));
  };

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (onResize === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    activeResizePointerRef.current = e.pointerId;
    setResizing(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer ids.
    }
    onResize(clampPanelWidth(window.innerWidth - e.clientX));
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (activeResizePointerRef.current !== e.pointerId || onResize === undefined) return;
    onResize(clampPanelWidth(window.innerWidth - e.clientX));
  };

  const handleResizePointerEnd = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (activeResizePointerRef.current !== e.pointerId) return;
    activeResizePointerRef.current = null;
    setResizing(false);
  };

  const doc = controller.getDocument();
  const selectedIds = [...controller.getSelectedIds()];
  const selected = selectedIds.length === 1 ? doc.elements.get(selectedIds[0]!) : undefined;
  const revision = controller.getRevision();
  const sysIdtfMergeKey = `sys-idtf-${idtfSession}`;
  const ruIdtfMergeKey = `main-ru-${idtfSession}`;
  const enIdtfMergeKey = `main-en-${idtfSession}`;
  const contentMergeKey = `content-${contentSession}`;
  const setSystemIdtf = useCallback(
    (id: string, value: string) => controller.executeCommand(new SetSystemIdtfCommand(id, value, sysIdtfMergeKey)),
    [controller, sysIdtfMergeKey],
  );
  const setMainIdtf = useCallback(
    (id: string, lang: string, value: string, mergeKey: string) =>
      controller.executeCommand(new SetMainIdtfCommand(id, lang, value, mergeKey)),
    [controller],
  );

  const selectedBadge =
    selected === undefined
      ? ''
      : ELEMENT_KIND_LABELS[selected.kind === 'node' && selected.content.kind !== 'empty' ? 'link' : selected.kind];
  const systemIdtfError = selected !== undefined ? validateSystemIdtfForElement(selected) : null;
  const extraLangs =
    selected === undefined
      ? []
      : Object.keys(selected.mainIdtfs)
          .filter((lang) => lang !== 'lang_ru' && lang !== 'lang_en' && (selected.mainIdtfs[lang] ?? '') !== '')
          .sort((a, b) => a.localeCompare(b));

  const nodeTypeOptions = useMemo(() => {
    if (selected?.kind !== 'node') return CANONICAL_NODE_TYPES_010;
    const base =
      selected.content.kind !== 'empty'
        ? [...LINK_TYPE_OPTIONS, ...CANONICAL_NODE_TYPES_010]
        : [...CANONICAL_NODE_TYPES_010];
    return base.includes(selected.scType) ? base : [selected.scType, ...base];
  }, [selected]);

  return (
    <aside
      className="side-panel"
      style={width !== undefined ? { width: `${width}px` } : undefined}
      aria-label="Панель свойств и SCs"
    >
      {onResize !== undefined && (
        <div
          className={`panel-resizer ${resizing ? 'active' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="Изменить ширину панели"
          title="Потяните влево или вправо, чтобы изменить ширину панели"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerEnd}
          onPointerCancel={handleResizePointerEnd}
        />
      )}
      <div className="panel-header">
        <div className="tab-group" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'inspector'}
            className={`tab-btn ${activeTab === 'inspector' ? 'active' : ''}`}
            onClick={() => onChangeTab('inspector')}
          >
            Свойства
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'scs'}
            className={`tab-btn ${activeTab === 'scs' ? 'active' : ''}`}
            onClick={() => onChangeTab('scs')}
          >
            SCs
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'spec'}
            className={`tab-btn ${activeTab === 'spec' ? 'active' : ''}`}
            onClick={() => onChangeTab('spec')}
          >
            Стандарт 0.10
          </button>
        </div>
        <button
          type="button"
          className="icon-btn small"
          onClick={onClose}
          title="Скрыть панель"
          aria-label="Скрыть панель"
        >
          ✕
        </button>
      </div>

      {activeTab === 'inspector' ? (
        <div className="panel-body">
          {selected === undefined ? (
            <div className="empty-state">
              {selectedIds.length > 1 ? (
                <>
                  <p>Выбрано элементов: {selectedIds.length}</p>
                  <button type="button" className="danger-btn" onClick={() => controller.deleteSelection()}>
                    Удалить выбранные
                  </button>
                </>
              ) : (
                <p>Выберите узел, ссылку, коннектор, шину или контур на холсте, чтобы редактировать свойства.</p>
              )}
            </div>
          ) : (
            <div className="inspector-form">
              <div className="meta-row">
                <span className="badge">{selectedBadge.toUpperCase()}</span>
                <span className="muted">#{selected.id}</span>
              </div>

              {selected.kind === 'node' && selected.visualAliasOfId !== undefined && (
                <div className="info-banner">
                  <span>Визуальный клон узла #{selected.visualAliasOfId}</span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => controller.select([selected.visualAliasOfId!])}
                  >
                    К оригиналу
                  </button>
                </div>
              )}

              {selected.kind === 'node' && selected.inferredScType !== undefined && (
                <div className="info-banner muted-banner">
                  <span>
                    Значок по префиксу: {getNodeTypeLabel(selected.inferredScType)} (в памяти задан общий scType).
                  </span>
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() =>
                      controller.executeCommand(new SetNodeTypeCommand(selected.id, selected.inferredScType!))
                    }
                  >
                    Закрепить тип
                  </button>
                </div>
              )}

              <label className="field">
                <span className="field-head">
                  <span>Системный идентификатор</span>
                  <code className="field-code">system_idtf</code>
                </span>
                <input
                  type="text"
                  value={selected.systemIdtf}
                  placeholder="Например: concept_threat"
                  onFocus={() => setIdtfSession((s) => s + 1)}
                  onChange={(e) => setSystemIdtf(selected.id, e.target.value)}
                />
                {systemIdtfError !== null && <span className="field-error">{systemIdtfError}</span>}
              </label>

              {selected.systemIdtf === '' &&
                (selected.kind === 'node' || selected.kind === 'contour') &&
                Object.values(selected.mainIdtfs).some((v) => v.length > 0) && (
                  <div className="info-banner muted-banner">
                    Не задан системный ID (system_idtf): при экспорте в SCs создастся локальный узел ..node_N и
                    дополнительная связка nrel_main_idtf. В OSTIS 0.10 рекомендуется задавать латинский system_idtf
                    (русское имя без системного ID — наследие KBE).
                  </div>
                )}

              <label className="field">
                <span className="field-head">
                  <span>Основной идентификатор (рус.)</span>
                  <code className="field-code">lang_ru</code>
                </span>
                <input
                  type="text"
                  value={selected.mainIdtfs['lang_ru'] ?? ''}
                  placeholder="Например: Угроза"
                  onFocus={() => setIdtfSession((s) => s + 1)}
                  onChange={(e) => setMainIdtf(selected.id, 'lang_ru', e.target.value, ruIdtfMergeKey)}
                />
              </label>

              <label className="field">
                <span className="field-head">
                  <span>Основной идентификатор (англ.)</span>
                  <code className="field-code">lang_en</code>
                </span>
                <input
                  type="text"
                  value={selected.mainIdtfs['lang_en'] ?? ''}
                  placeholder="Например: Threat"
                  onFocus={() => setIdtfSession((s) => s + 1)}
                  onChange={(e) => setMainIdtf(selected.id, 'lang_en', e.target.value, enIdtfMergeKey)}
                />
              </label>

              {extraLangs.map((lang) => (
                <label key={lang} className="field">
                  <span className="field-head">
                    <span>Дополнительный язык</span>
                    <code className="field-code">{lang}</code>
                  </span>
                  <input
                    type="text"
                    value={selected.mainIdtfs[lang] ?? ''}
                    onFocus={() => setIdtfSession((s) => s + 1)}
                    onChange={(e) => setMainIdtf(selected.id, lang, e.target.value, `main-${lang}-${idtfSession}`)}
                  />
                </label>
              ))}

              {selected.kind === 'node' && (
                <>
                  <label className="field">
                    <span>Тип sc-элемента (OSTIS 0.10)</span>
                    <select
                      value={selected.scType}
                      onChange={(e) =>
                        controller.executeCommand(new SetNodeTypeCommand(selected.id, Number(e.target.value)))
                      }
                    >
                      {nodeTypeOptions.map((scType) => (
                        <option key={scType} value={scType}>
                          {getNodeTypeLabel(scType)}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="field">
                    <span>Содержимое (sc-ссылка)</span>
                    <select
                      value={selected.content.kind}
                      onChange={(e) => {
                        const kind = e.target.value as ScgContentKind;
                        const mimeType =
                          kind === 'empty'
                            ? ''
                            : kind === 'url'
                              ? 'text/uri-list'
                              : selected.content.mimeType || 'content/term';
                        controller.executeCommand(
                          new SetContentCommand(selected.id, {
                            ...selected.content,
                            kind,
                            mimeType,
                            visible: kind !== 'empty',
                          }),
                        );
                      }}
                    >
                      {selected.content.kind === 'data' && <option value="data">Бинарные данные (base64)</option>}
                      {CONTENT_KINDS.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  {selected.content.kind !== 'empty' && (
                    <>
                      {selected.content.kind === 'data' ? (
                        <div className="info-banner muted-banner">
                          Бинарный контент (base64, {selected.content.mimeType || 'application/octet-stream'})
                        </div>
                      ) : (
                        <label className="field">
                          <span>{selected.content.kind === 'url' ? 'Адрес ссылки (URL)' : 'Текст или значение'}</span>
                          <textarea
                            rows={selected.content.kind === 'url' ? 2 : 3}
                            value={selected.content.data}
                            placeholder={
                              selected.content.kind === 'url' ? 'https://ostis.net' : 'Содержимое sc-ссылки...'
                            }
                            onFocus={() => setContentSession((s) => s + 1)}
                            onChange={(e) =>
                              controller.executeCommand(
                                new SetContentCommand(
                                  selected.id,
                                  { ...selected.content, data: e.target.value },
                                  contentMergeKey,
                                ),
                              )
                            }
                          />
                        </label>
                      )}
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={selected.content.visible}
                          onChange={(e) =>
                            controller.executeCommand(
                              new SetContentCommand(selected.id, { ...selected.content, visible: e.target.checked }),
                            )
                          }
                        />
                        <span>Показывать карточку на холсте</span>
                      </label>
                    </>
                  )}
                </>
              )}

              {selected.kind === 'pair' && (
                <>
                  <label className="field">
                    <span>Тип sc-коннектора (OSTIS 0.10)</span>
                    <select
                      value={selected.scType}
                      onChange={(e) =>
                        controller.executeCommand(new SetPairTypeCommand(selected.id, Number(e.target.value)))
                      }
                    >
                      {!CANONICAL_PAIR_TYPES_010.includes(selected.scType) && (
                        <option value={selected.scType}>
                          {getPairTypeLabel(selected.scType, isLegacyTemporalFuzzyPair(selected))}
                        </option>
                      )}
                      {CANONICAL_PAIR_TYPES_010.map((scType) => (
                        <option key={scType} value={scType}>
                          {getPairTypeLabel(scType)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => controller.executeCommand(new ReversePairCommand(selected.id))}
                  >
                    Развернуть направление
                  </button>
                </>
              )}

              <div className="divider" />
              <button type="button" className="danger-btn" onClick={() => controller.deleteSelection()}>
                Удалить элемент
              </button>
            </div>
          )}
        </div>
      ) : activeTab === 'scs' ? (
        <ScsPreviewTab
          doc={doc}
          revision={revision}
          mapStandardKeynodes={mapStandardKeynodes}
          onToggleMapStandardKeynodes={onToggleMapStandardKeynodes}
          onDownloadScs={onDownloadScs}
          onToast={onToast}
        />
      ) : (
        <SpecTab theme={theme} onLoadScsExample={onLoadScsExample} onToast={onToast} />
      )}
    </aside>
  );
}
