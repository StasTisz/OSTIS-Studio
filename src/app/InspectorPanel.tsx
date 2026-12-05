import { useCallback, useMemo, useRef, useState } from 'react';
import {
  ReversePairCommand,
  SetContentCommand,
  SetMainIdtfCommand,
  SetNodeTypeCommand,
  SetPairTypeCommand,
  SetSystemIdtfCommand,
} from '../core/commands.ts';
import type { ScgContentKind } from '../core/model.ts';
import { CANONICAL_NODE_TYPES_010, CANONICAL_PAIR_TYPES_010 } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import { writeScs } from '../serialization/scs/write.ts';
import { getNodeTypeLabel, getPairTypeLabel } from './labels.ts';

export type RightPanelTab = 'inspector' | 'scs';

interface InspectorPanelProps {
  readonly controller: EditorController;
  readonly activeTab: RightPanelTab;
  readonly width?: number;
  readonly onResize?: (width: number) => void;
  readonly onChangeTab: (tab: RightPanelTab) => void;
  readonly onClose: () => void;
  readonly onDownloadScs: (text: string) => void;
  readonly onToast: (msg: string) => void;
}

const CONTENT_KINDS: readonly { readonly value: ScgContentKind; readonly label: string }[] = [
  { value: 'empty', label: 'Нет контента' },
  { value: 'string', label: 'Строка (term)' },
  { value: 'int', label: 'Целое число' },
  { value: 'real', label: 'Вещественное число' },
];

export function InspectorPanel({
  controller,
  activeTab,
  width,
  onResize,
  onChangeTab,
  onClose,
  onDownloadScs,
  onToast,
}: InspectorPanelProps) {
  const [copied, setCopied] = useState(false);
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
  // Regenerate only when the document actually changed (revision), not on every pan/hover render.
  const revision = controller.getRevision();
  const scsResult = useMemo(() => (activeTab === 'scs' ? writeScs(doc) : null), [doc, revision, activeTab]);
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

  const handleCopyScs = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      onToast('SCs скопирован в буфер обмена');
      setTimeout(() => setCopied(false), 1500);
    } catch {
      onToast('Не удалось скопировать в буфер');
    }
  };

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
                <p>Выберите узел, пару, шину или контур на холсте, чтобы редактировать его свойства.</p>
              )}
            </div>
          ) : (
            <div className="inspector-form">
              <div className="meta-row">
                <span className="badge">{selected.kind.toUpperCase()}</span>
                <span className="muted">id: {selected.id}</span>
              </div>

              <label className="field">
                <span>Системный ID (system_idtf)</span>
                <input
                  type="text"
                  value={selected.systemIdtf}
                  placeholder="Например: sun"
                  onFocus={() => setIdtfSession((s) => s + 1)}
                  onChange={(e) => setSystemIdtf(selected.id, e.target.value)}
                />
              </label>

              <label className="field">
                <span>Основной idtf (lang_ru)</span>
                <input
                  type="text"
                  value={selected.mainIdtfs['lang_ru'] ?? ''}
                  placeholder="Например: Солнце"
                  onFocus={() => setIdtfSession((s) => s + 1)}
                  onChange={(e) => setMainIdtf(selected.id, 'lang_ru', e.target.value, ruIdtfMergeKey)}
                />
              </label>

              <label className="field">
                <span>Основной idtf (lang_en)</span>
                <input
                  type="text"
                  value={selected.mainIdtfs['lang_en'] ?? ''}
                  placeholder="Например: Sun"
                  onFocus={() => setIdtfSession((s) => s + 1)}
                  onChange={(e) => setMainIdtf(selected.id, 'lang_en', e.target.value, enIdtfMergeKey)}
                />
              </label>

              {selected.kind === 'node' && (
                <>
                  <label className="field">
                    <span>Тип SCg-узла</span>
                    <select
                      value={selected.scType}
                      onChange={(e) =>
                        controller.executeCommand(new SetNodeTypeCommand(selected.id, Number(e.target.value)))
                      }
                    >
                      {!CANONICAL_NODE_TYPES_010.includes(selected.scType) && (
                        <option value={selected.scType}>{getNodeTypeLabel(selected.scType)}</option>
                      )}
                      {CANONICAL_NODE_TYPES_010.map((scType) => (
                        <option key={scType} value={scType}>
                          {getNodeTypeLabel(scType)}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="field">
                    <span>Контент (sc-link)</span>
                    <select
                      value={selected.content.kind === 'data' ? 'string' : selected.content.kind}
                      onChange={(e) => {
                        const kind = e.target.value as ScgContentKind;
                        controller.executeCommand(
                          new SetContentCommand(selected.id, {
                            ...selected.content,
                            kind,
                            mimeType: kind === 'empty' ? '' : selected.content.mimeType || 'content/term',
                            visible: kind === 'empty' ? false : true,
                          }),
                        );
                      }}
                    >
                      {CONTENT_KINDS.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  {selected.content.kind !== 'empty' && (
                    <>
                      <label className="field">
                        <span>Значение ссылки</span>
                        <textarea
                          rows={3}
                          value={selected.content.data}
                          placeholder="Содержимое sc-ссылки..."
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
                    <span>Тип SCg-пары / дуги</span>
                    <select
                      value={selected.scType}
                      onChange={(e) =>
                        controller.executeCommand(new SetPairTypeCommand(selected.id, Number(e.target.value)))
                      }
                    >
                      {!CANONICAL_PAIR_TYPES_010.includes(selected.scType) && (
                        <option value={selected.scType}>
                          {getPairTypeLabel(selected.scType, selected.legacyTemporalFuzzy)}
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
      ) : (
        <div className="panel-body scs-tab">
          <div className="scs-actions">
            <button type="button" className="secondary-btn" onClick={() => void handleCopyScs(scsResult?.text ?? '')}>
              {copied ? 'Скопировано' : 'Копировать'}
            </button>
            <button type="button" className="primary-btn" onClick={() => onDownloadScs(scsResult?.text ?? '')}>
              Скачать .scs
            </button>
          </div>

          {scsResult !== null && scsResult.warnings.length > 0 && (
            <details className="warnings-box">
              <summary>Предупреждения экспорта ({scsResult.warnings.length})</summary>
              <ul>
                {scsResult.warnings.slice(0, 12).map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </details>
          )}

          <pre className="scs-code">{scsResult?.text || '// Документ пуст'}</pre>
        </div>
      )}
    </aside>
  );
}
