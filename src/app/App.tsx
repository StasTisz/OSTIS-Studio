/*
 * Application shell: owns the `EditorController`, the view state (theme, grid, panel, toast)
 * and composes the top bar, canvas, tool dock, inspector panel and popovers. File operations
 * live in `useDocumentIO`; the chrome pieces are `TopBar`, `ToolDock`, `QuickIdtf`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createDocument } from '../core/document.ts';
import { findRedundantDictionaryNodeIds, getDisplayIdtf, type ScgDocument } from '../core/model.ts';
import { EditorController } from '../input/controller.ts';
import { DARK_THEME, LIGHT_THEME } from '../rendering/alphabet.ts';
import type { GridStyle } from '../rendering/renderer.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES } from '../serialization/scs/write.ts';
import { InspectorPanel, type RightPanelTab } from './InspectorPanel.tsx';
import { formatConnectionStatusLabel, formatDeltaBadge, resolveEffectiveWorkspaceIdtf } from './ostisHelpers.ts';
import { QuickIdtf, type QuickIdtfState } from './QuickIdtf.tsx';
import { ScgCanvas } from './ScgCanvas.tsx';
import { ToolDock } from './ToolDock.tsx';
import { TopBar, type ElementCounts } from './TopBar.tsx';
import { TOOL_META } from './labels.ts';
import { useDocumentIO } from './useDocumentIO.ts';
import { useOstisSync } from './useOstisSync.ts';

const EMPTY_HIDDEN_IDS: ReadonlySet<string> = new Set();
const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file']);

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

function isNativeSpaceControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  if (tag === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

/** Root OSTIS Studio web shell wiring `EditorController`, canvas, menus, dock, and side panels. */
export function App() {
  const controller = useMemo(() => new EditorController(createDocument()), []);
  const [, setTick] = useState(0);
  const [themeMode, setThemeMode] = useState<'light' | 'dark'>('light');
  const [gridStyle, setGridStyle] = useState<GridStyle>('lines');
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<RightPanelTab>('inspector');
  const [panelWidth, setPanelWidth] = useState<number>(340);
  const [toast, setToast] = useState<string | null>(null);
  const [quickIdtf, setQuickIdtf] = useState<(QuickIdtfState & { readonly doc: ScgDocument }) | null>(null);
  const [mapStandardKeynodes, setMapStandardKeynodes] = useState(DEFAULT_MAP_STANDARD_KEYNODES);
  const [compactScsImport, setCompactScsImport] = useState(true);
  const [hideDictionaryNodes, setHideDictionaryNodes] = useState(true);
  const [saveScsWithLayout, setSaveScsWithLayout] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );

  const mountedRef = useRef(true);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideDictionaryNodesRef = useRef(hideDictionaryNodes);

  useEffect(() => {
    hideDictionaryNodesRef.current = hideDictionaryNodes;
  }, [hideDictionaryNodes]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  const showToast = useCallback((message: string): void => {
    if (!mountedRef.current) return;
    setToast(message);
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      if (mountedRef.current) setToast(null);
    }, 2800);
  }, []);

  const doc = controller.getDocument();
  const tool = controller.getTool();
  const zoomPercent = Math.round(controller.getViewport().zoom * 100);
  const theme = themeMode === 'dark' ? DARK_THEME : LIGHT_THEME;
  const revision = controller.getRevision();

  const redundantDictIds = useMemo(() => findRedundantDictionaryNodeIds(doc), [doc, revision]);
  const hiddenIds = hideDictionaryNodes && redundantDictIds.size > 0 ? redundantDictIds : undefined;

  useEffect(() => {
    controller.setHiddenIds(hiddenIds ?? EMPTY_HIDDEN_IDS);
  }, [controller, hiddenIds]);

  const computeHiddenIds = useCallback(
    (nextDoc: ScgDocument): ReadonlySet<string> =>
      hideDictionaryNodesRef.current ? findRedundantDictionaryNodeIds(nextDoc) : EMPTY_HIDDEN_IDS,
    [],
  );

  const counts: ElementCounts = useMemo(() => {
    let nodes = 0;
    let pairs = 0;
    let buses = 0;
    let contours = 0;
    for (const el of doc.elements.values()) {
      if (el.kind === 'node') nodes++;
      else if (el.kind === 'pair') pairs++;
      else if (el.kind === 'bus') buses++;
      else contours++;
    }
    return { nodes, pairs, buses, contours };
  }, [doc, revision]);

  const io = useDocumentIO(
    controller,
    showToast,
    mapStandardKeynodes,
    compactScsImport,
    saveScsWithLayout,
    theme,
    hiddenIds,
    computeHiddenIds,
  );
  const ostis = useOstisSync(controller, showToast);

  useEffect(() => {
    return controller.subscribe(() => setTick((v) => v + 1));
  }, [controller]);

  // Close QuickIdtf immediately if its target element was deleted, hidden, or replaced by a new document.
  useEffect(() => {
    if (quickIdtf === null) return;
    if (
      quickIdtf.doc !== doc ||
      !doc.elements.has(quickIdtf.elementId) ||
      (hiddenIds?.has(quickIdtf.elementId) ?? false)
    ) {
      setQuickIdtf(null);
    }
  }, [doc, revision, hiddenIds, quickIdtf]);

  // Tap on a node or contour (not a bus or pair) opens the in-place identifier popover.
  useEffect(() => {
    return controller.onElementTap((elementId, screenPt) => {
      if (controller.getHiddenIds().has(elementId)) return;
      const targetDoc = controller.getDocument();
      const el = targetDoc.elements.get(elementId);
      if (el === undefined || el.kind === 'bus' || el.kind === 'pair') return;
      setQuickIdtf({ doc: targetDoc, elementId, x: screenPt.x, y: screenPt.y, value: getDisplayIdtf(el) });
    });
  }, [controller]);

  useEffect(() => {
    document.documentElement.dataset['theme'] = themeMode;
  }, [themeMode]);

  useEffect(() => {
    const onFullscreenChange = (): void => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const onOutsidePointerDown = (e: PointerEvent): void => {
      const insidePopover = e.target instanceof Element && e.target.closest('.quick-idtf-wrap') !== null;
      if (!insidePopover) setQuickIdtf(null);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('pointerdown', onOutsidePointerDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('pointerdown', onOutsidePointerDown);
    };
  }, []);

  // Global keyboard shortcuts (text fields block all shortcuts; buttons/checkboxes keep native Space).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      if (isTextEditableTarget(e.target)) return;
      if ((e.code === 'Space' || e.key === ' ') && isNativeSpaceControl(e.target)) return;
      const handled = controller.onKeyDown({
        key: e.key,
        code: e.code,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
      });
      if (handled) e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      controller.onKeyUp({ key: e.key, code: e.code });
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [controller]);

  const toggleFullscreen = useCallback(async (): Promise<void> => {
    try {
      if (document.fullscreenElement) {
        if (typeof document.exitFullscreen !== 'function') {
          showToast('Полноэкранный режим недоступен в этом браузере');
          return;
        }
        await document.exitFullscreen();
      } else {
        if (typeof document.documentElement.requestFullscreen !== 'function') {
          showToast('Полноэкранный режим недоступен в этом браузере');
          return;
        }
        await document.documentElement.requestFullscreen();
      }
    } catch {
      if (mountedRef.current) {
        showToast('Полноэкранный режим недоступен в этом браузере');
      }
    }
  }, [showToast]);

  const ensurePanelReadingWidth = useCallback((tab: RightPanelTab): void => {
    if ((tab !== 'spec' && tab !== 'ostis') || typeof window === 'undefined') return;
    const viewportW = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
    const maxW = Math.min(viewportW, Math.max(220, viewportW - 52));
    const desired = Math.min(tab === 'spec' ? 460 : 380, maxW);
    setPanelWidth((w) => Math.min(maxW, Math.max(w, desired)));
  }, []);

  const togglePanel = useCallback(
    (tab: RightPanelTab): void => {
      const openingOrSwitching = !panelOpen || panelTab !== tab;
      if (openingOrSwitching) ensurePanelReadingWidth(tab);
      setPanelOpen((open) => !(open && panelTab === tab));
      setPanelTab(tab);
    },
    [ensurePanelReadingWidth, panelOpen, panelTab],
  );

  const handleOpenFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file === undefined) return;
      await io.openFile(file);
    },
    [io],
  );

  const activeToolHint = TOOL_META.find((t) => t.id === tool)?.hint;
  const activeQuickIdtf =
    quickIdtf !== null &&
    quickIdtf.doc === doc &&
    doc.elements.has(quickIdtf.elementId) &&
    !(hiddenIds?.has(quickIdtf.elementId) ?? false)
      ? quickIdtf
      : null;

  return (
    <div className="app-shell">
      <input
        ref={io.fileInputRef}
        type="file"
        accept=".gwf,.xml,.scs"
        style={{ display: 'none' }}
        onChange={(e) => void handleOpenFile(e)}
      />

      <TopBar
        controller={controller}
        io={io}
        panelOpen={panelOpen}
        panelTab={panelTab}
        onTogglePanel={togglePanel}
        themeMode={themeMode}
        onToggleTheme={() => setThemeMode((m) => (m === 'light' ? 'dark' : 'light'))}
        compactScsImport={compactScsImport}
        onToggleCompactScsImport={() => setCompactScsImport((v) => !v)}
        hideDictionaryNodes={hideDictionaryNodes}
        redundantDictCount={redundantDictIds.size}
        onToggleHideDictionaryNodes={() => setHideDictionaryNodes((v) => !v)}
        saveScsWithLayout={saveScsWithLayout}
        onToggleSaveScsWithLayout={() => setSaveScsWithLayout((v) => !v)}
        gridStyle={gridStyle}
        onSetGridStyle={setGridStyle}
        zoomPercent={zoomPercent}
        counts={counts}
        activeToolHint={activeToolHint}
        isFullscreen={isFullscreen}
        onToggleFullscreen={() => void toggleFullscreen()}
        ostis={ostis}
        showToast={showToast}
      />

      {/* Main CAD viewport and docked palettes */}
      <div className="cad-workspace">
        <ScgCanvas controller={controller} theme={theme} gridStyle={gridStyle} hiddenIds={hiddenIds} />

        <ToolDock controller={controller} theme={theme} />

        {panelOpen && (
          <InspectorPanel
            controller={controller}
            theme={theme}
            activeTab={panelTab}
            width={panelWidth}
            onResize={setPanelWidth}
            onChangeTab={(tab) => {
              ensurePanelReadingWidth(tab);
              setPanelTab(tab);
            }}
            onClose={() => setPanelOpen(false)}
            onDownloadScs={io.downloadScs}
            onLoadScsExample={io.loadScsText}
            mapStandardKeynodes={mapStandardKeynodes}
            onToggleMapStandardKeynodes={() => setMapStandardKeynodes((v) => !v)}
            saveScsWithLayout={saveScsWithLayout}
            onToggleSaveScsWithLayout={() => setSaveScsWithLayout((v) => !v)}
            ostis={ostis}
            onToast={showToast}
          />
        )}

        {toast !== null && (
          <div className="toast" role="status" aria-live="polite">
            {toast}
          </div>
        )}

        {activeQuickIdtf !== null && (
          <QuickIdtf
            controller={controller}
            state={activeQuickIdtf}
            onValueChange={(value) => setQuickIdtf((cur) => (cur !== null ? { ...cur, value } : null))}
            onClose={() => setQuickIdtf(null)}
          />
        )}
      </div>

      {/* Bottom IDE status bar: live sc-server badge, active tool hint, and canvas telemetry */}
      <footer className="ide-statusbar" aria-label="Строка состояния IDE">
        <div className="ide-status-left">
          <button
            type="button"
            className="ide-status-btn"
            title={`Открыть панель подключения к базе знаний (${ostis.endpointUrl})`}
            onClick={() => togglePanel('ostis')}
          >
            <span className={`ostis-dot ostis-dot-${ostis.status}`} aria-hidden="true" />
            <span>
              sc-server: {formatConnectionStatusLabel(ostis.status)}
              {ostis.status === 'connected' ? ` • ${resolveEffectiveWorkspaceIdtf(ostis.workspaceIdtf)}` : ''}
            </span>
            {ostis.status === 'connected' && ostis.pendingDelta.total > 0 && (
              <span className="ide-status-delta">{formatDeltaBadge(ostis.pendingDelta)}</span>
            )}
          </button>
          {activeToolHint !== undefined && <span className="ide-status-hint">{activeToolHint}</span>}
        </div>
        <div className="cad-hud ide-status-right" aria-hidden="true">
          <span>Масштаб {zoomPercent}%</span>
          <span>Узлы: {counts.nodes}</span>
          <span>Связи: {counts.pairs}</span>
          {counts.buses > 0 && <span>Шины: {counts.buses}</span>}
          {counts.contours > 0 && <span>Контуры: {counts.contours}</span>}
        </div>
      </footer>
    </div>
  );
}
