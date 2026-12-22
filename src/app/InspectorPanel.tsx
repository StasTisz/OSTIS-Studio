/*
 * Resizable right-hand inspector & preview panel: switches between element properties
 * (`InspectorIdtfSection`, `NodeInspectorSection`, `PairInspectorSection`,
 * `ContourBusInspectorSection`), live SCs preview (`ScsPreviewTab`), and the OSTIS 0.10 spec.
 */

import { useRef, useState } from 'react';
import { ScType } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES } from '../serialization/scs/write.ts';
import { ContourBusInspectorSection } from './ContourBusInspectorSection.tsx';
import { InspectorIdtfSection } from './InspectorIdtfSection.tsx';
import { ELEMENT_KIND_LABELS } from './labels.ts';
import { NodeInspectorBanners, NodeInspectorSection } from './NodeInspectorSection.tsx';
import { resolveCanonicalElement, resolveCanonicalScAddr } from './ostisHelpers.ts';
import { OstisPanel } from './OstisPanel.tsx';
import { PairInspectorSection } from './PairInspectorSection.tsx';
import { ScsPreviewTab } from './ScsPreviewTab.tsx';
import { SpecTab } from './SpecTab.tsx';
import type { OstisSyncController } from './useOstisSync.ts';

/** Active tab identifier for the resizable right-hand side panel. */
export type RightPanelTab = 'inspector' | 'scs' | 'ostis' | 'spec';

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
  readonly saveScsWithLayout?: boolean;
  readonly onToggleSaveScsWithLayout?: () => void;
  readonly ostis?: OstisSyncController;
  readonly onToast: (msg: string) => void;
}

/** Resizable side panel hosting the element property inspector, live SCs preview, and OSTIS 0.10 reference. */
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
  saveScsWithLayout,
  onToggleSaveScsWithLayout,
  ostis,
  onToast,
}: InspectorPanelProps) {
  const [resizing, setResizing] = useState(false);
  const activeResizePointerRef = useRef<number | null>(null);

  const clampPanelWidth = (raw: number): number => {
    const viewportW = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
    const maxW = Math.min(viewportW, Math.max(220, viewportW - 52));
    const minW = Math.min(260, maxW);
    if (!Number.isFinite(raw)) return minW;
    return Math.min(maxW, Math.max(minW, Math.round(raw)));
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
  const canonicalSelected = resolveCanonicalElement(doc, selected);
  const selectedScAddr = resolveCanonicalScAddr(doc, selected);
  const revision = controller.getRevision();
  const selectedBadge =
    selected === undefined
      ? ''
      : ELEMENT_KIND_LABELS[
          selected.kind === 'node' && (selected.content.kind !== 'empty' || ScType.from(selected.scType).isLink())
            ? 'link'
            : selected.kind
        ];

  return (
    <aside
      className="side-panel"
      style={width !== undefined && Number.isFinite(width) ? { width: `${clampPanelWidth(width)}px` } : undefined}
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
          onLostPointerCapture={handleResizePointerEnd}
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
          {ostis !== undefined && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'ostis'}
              className={`tab-btn tab-btn-ostis ${activeTab === 'ostis' ? 'active' : ''}`}
              title="Подключение к sc-server, поиск по БЗ и запуск агентов"
              onClick={() => onChangeTab('ostis')}
            >
              <span className={`ostis-dot ostis-dot-${ostis.status}`} aria-hidden="true" />
              <span>БЗ</span>
            </button>
          )}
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
                <div className="meta-row-left">
                  <span className="badge">{selectedBadge.toUpperCase()}</span>
                  {selectedScAddr !== undefined && (
                    <span className="scaddr-chip" title="Адрес элемента в живой памяти sc-memory">
                      @{selectedScAddr}
                    </span>
                  )}
                </div>
                <div className="meta-row-right">
                  {selectedScAddr !== undefined && ostis !== undefined && ostis.status === 'connected' && (
                    <button
                      type="button"
                      className="spec-mini-btn"
                      disabled={ostis.busyAction !== null}
                      title="Загрузить связанные элементы (1-hop окрестность) из sc-memory"
                      onClick={() => void ostis.pullNeighborhood(selectedScAddr, 100)}
                    >
                      Окрестность
                    </button>
                  )}
                  <span className="muted">#{selected.id}</span>
                </div>
              </div>

              {selected.kind === 'node' && <NodeInspectorBanners controller={controller} node={selected} />}
              {selected.kind !== 'bus' && (
                <InspectorIdtfSection key={`idtf-${selected.id}`} controller={controller} element={selected} />
              )}
              {selected.kind === 'node' && (
                <NodeInspectorSection
                  key={`node-${selected.id}`}
                  controller={controller}
                  node={selected}
                  onToast={onToast}
                />
              )}
              {selected.kind === 'pair' && <PairInspectorSection controller={controller} pair={selected} />}
              {(selected.kind === 'bus' || selected.kind === 'contour') && (
                <ContourBusInspectorSection controller={controller} doc={doc} element={selected} />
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
          {...(saveScsWithLayout !== undefined ? { includeLayout: saveScsWithLayout } : {})}
          {...(onToggleSaveScsWithLayout !== undefined ? { onToggleIncludeLayout: onToggleSaveScsWithLayout } : {})}
          onDownloadScs={onDownloadScs}
          onToast={onToast}
        />
      ) : activeTab === 'ostis' && ostis !== undefined ? (
        <OstisPanel
          ostis={ostis}
          {...(canonicalSelected !== undefined ? { selectedElement: canonicalSelected } : {})}
          onToast={onToast}
        />
      ) : (
        <SpecTab theme={theme} onLoadScsExample={onLoadScsExample} onToast={onToast} />
      )}
    </aside>
  );
}
