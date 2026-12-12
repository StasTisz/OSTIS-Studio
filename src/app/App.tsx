/*
 * Application shell: owns the `EditorController`, the view state (theme, grid, panel, toast)
 * and composes the top bar, canvas, tool dock, inspector panel and popovers. File operations
 * live in `useDocumentIO`; the chrome pieces are `TopBar`, `ToolDock`, `QuickIdtf`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createDocument } from '../core/document.ts';
import { findRedundantDictionaryNodeIds, getDisplayIdtf } from '../core/model.ts';
import { EditorController } from '../input/controller.ts';
import { DARK_THEME, LIGHT_THEME } from '../rendering/alphabet.ts';
import type { GridStyle } from '../rendering/renderer.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES } from '../serialization/scs/write.ts';
import { InspectorPanel, type RightPanelTab } from './InspectorPanel.tsx';
import { QuickIdtf, type QuickIdtfState } from './QuickIdtf.tsx';
import { ScgCanvas } from './ScgCanvas.tsx';
import { ToolDock } from './ToolDock.tsx';
import { TopBar, type ElementCounts } from './TopBar.tsx';
import { TOOL_META } from './labels.ts';
import { useDocumentIO } from './useDocumentIO.ts';

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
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
  const [quickIdtf, setQuickIdtf] = useState<QuickIdtfState | null>(null);
  const [mapStandardKeynodes, setMapStandardKeynodes] = useState(DEFAULT_MAP_STANDARD_KEYNODES);
  const [compactScsImport, setCompactScsImport] = useState(true);
  const [hideDictionaryNodes, setHideDictionaryNodes] = useState(true);
  const [saveScsWithLayout, setSaveScsWithLayout] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(
    () => typeof document !== 'undefined' && document.fullscreenElement !== null,
  );

  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string): void => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  const doc = controller.getDocument();
  const tool = controller.getTool();
  const zoomPercent = Math.round(controller.getViewport().zoom * 100);
  const theme = themeMode === 'dark' ? DARK_THEME : LIGHT_THEME;
  const revision = controller.getRevision();

  const prevDictIdsRef = useRef<ReadonlySet<string>>(new Set());
  const redundantDictIds = useMemo(() => {
    const next = findRedundantDictionaryNodeIds(doc);
    if (setsEqual(prevDictIdsRef.current, next)) return prevDictIdsRef.current;
    prevDictIdsRef.current = next;
    return next;
  }, [doc, revision]);
  const hiddenIds = hideDictionaryNodes && redundantDictIds.size > 0 ? redundantDictIds : undefined;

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
  );

  useEffect(() => {
    return controller.subscribe(() => setTick((v) => v + 1));
  }, [controller]);

  // Tap on a node or contour (not a bus or pair) opens the in-place identifier popover.
  useEffect(() => {
    return controller.onElementTap((elementId, screenPt) => {
      const el = controller.getDocument().elements.get(elementId);
      if (el === undefined || el.kind === 'bus' || el.kind === 'pair') return;
      setQuickIdtf({ elementId, x: screenPt.x, y: screenPt.y, value: getDisplayIdtf(el) });
    });
  }, [controller]);

  useEffect(() => {
    document.documentElement.dataset['theme'] = themeMode;
  }, [themeMode]);

  useEffect(() => {
    const onFullscreenChange = (): void => {
      setIsFullscreen(document.fullscreenElement !== null);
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

  // Global keyboard shortcuts (ignored while typing inside form inputs).
  useEffect(() => {
    const isFormField = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (isFormField(e.target)) return;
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
      if (isFormField(e.target)) return;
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
      if (document.fullscreenElement !== null) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      showToast('Полноэкранный режим недоступен в этом браузере');
    }
  }, [showToast]);

  const ensureSpecReadingWidth = useCallback((tab: RightPanelTab): void => {
    if (tab !== 'spec' || typeof window === 'undefined') return;
    setPanelWidth((w) => Math.max(w, Math.min(460, window.innerWidth - 60)));
  }, []);

  const togglePanel = useCallback(
    (tab: RightPanelTab): void => {
      const openingOrSwitching = !panelOpen || panelTab !== tab;
      if (openingOrSwitching) ensureSpecReadingWidth(tab);
      setPanelOpen((open) => !(open && panelTab === tab));
      setPanelTab(tab);
    },
    [ensureSpecReadingWidth, panelOpen, panelTab],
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
              ensureSpecReadingWidth(tab);
              setPanelTab(tab);
            }}
            onClose={() => setPanelOpen(false)}
            onDownloadScs={io.downloadScs}
            onLoadScsExample={io.loadScsText}
            mapStandardKeynodes={mapStandardKeynodes}
            onToggleMapStandardKeynodes={() => setMapStandardKeynodes((v) => !v)}
            onToast={showToast}
          />
        )}

        <div className="cad-hud" aria-hidden="true">
          <span>Масштаб {zoomPercent}%</span>
          <span>Узлы: {counts.nodes}</span>
          <span>Связи: {counts.pairs}</span>
          {counts.contours > 0 && <span>Контуры: {counts.contours}</span>}
        </div>

        {toast !== null && <div className="toast">{toast}</div>}

        {quickIdtf !== null && (
          <QuickIdtf
            controller={controller}
            state={quickIdtf}
            onValueChange={(value) => setQuickIdtf({ ...quickIdtf, value })}
            onClose={() => setQuickIdtf(null)}
          />
        )}
      </div>
    </div>
  );
}
