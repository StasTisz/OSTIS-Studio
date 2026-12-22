/*
 * Docked top bar: file menu (`TopBarFileMenu`), undo/redo, brand & document tab,
 * right-panel tabs, view settings menu (`TopBarViewMenu`), and fullscreen toggle.
 */

import { useEffect, useState } from 'react';
import logoUrl from '../../assets/logo.png';
import logoDarkUrl from '../../assets/logo_dark.png';
import type { EditorController } from '../input/controller.ts';
import type { GridStyle } from '../rendering/renderer.ts';
import {
  BookIcon,
  CodeIcon,
  FullscreenEnterIcon,
  FullscreenExitIcon,
  PropertiesIcon,
  RedoIcon,
  ServerIcon,
  UndoIcon,
} from './icons.tsx';
import type { RightPanelTab } from './InspectorPanel.tsx';
import { formatConnectionStatusLabel, formatDeltaBadge } from './ostisHelpers.ts';
import { TopBarFileMenu } from './TopBarFileMenu.tsx';
import { TopBarViewMenu } from './TopBarViewMenu.tsx';
import type { DocumentIO } from './useDocumentIO.ts';
import type { OstisSyncController } from './useOstisSync.ts';

/** Element kind totals displayed in the View menu status readout. */
export interface ElementCounts {
  readonly nodes: number;
  readonly pairs: number;
  readonly buses: number;
  readonly contours: number;
}

/** Alias of `RightPanelTab` re-exported for top-level `App` wiring. */
export type PanelTab = RightPanelTab;

interface TopBarProps {
  readonly controller: EditorController;
  readonly io: DocumentIO;
  readonly panelOpen: boolean;
  readonly panelTab: PanelTab;
  readonly onTogglePanel: (tab: PanelTab) => void;
  readonly themeMode: 'light' | 'dark';
  readonly onToggleTheme: () => void;
  readonly compactScsImport: boolean;
  readonly onToggleCompactScsImport: () => void;
  readonly hideDictionaryNodes: boolean;
  readonly redundantDictCount: number;
  readonly onToggleHideDictionaryNodes: () => void;
  readonly saveScsWithLayout: boolean;
  readonly onToggleSaveScsWithLayout: () => void;
  readonly gridStyle: GridStyle;
  readonly onSetGridStyle: (style: GridStyle) => void;
  readonly zoomPercent: number;
  readonly counts: ElementCounts;
  readonly activeToolHint?: string;
  readonly isFullscreen: boolean;
  readonly onToggleFullscreen: () => void;
  readonly ostis?: OstisSyncController;
  readonly showToast: (message: string) => void;
}

/** Top toolbar coordinating file/view menus, undo/redo, delete, side-panel tabs, and fullscreen. */
export function TopBar(props: TopBarProps) {
  const { controller, io } = props;
  const [openMenu, setOpenMenu] = useState<'file' | 'settings' | null>(null);
  const history = controller.getHistory();
  const selectedCount = controller.getSelectedIds().size;

  useEffect(() => {
    const onOutsidePointerDown = (e: PointerEvent): void => {
      if (e.target instanceof Element && e.target.closest('.menu-wrap') === null) setOpenMenu(null);
    };
    window.addEventListener('pointerdown', onOutsidePointerDown);
    return () => {
      window.removeEventListener('pointerdown', onOutsidePointerDown);
    };
  }, []);

  useEffect(() => {
    if (openMenu === null) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [openMenu]);

  const togglePanel = (tab: PanelTab): void => props.onTogglePanel(tab);
  const ostis = props.ostis;
  const ostisDeltaBadge = ostis !== undefined ? formatDeltaBadge(ostis.pendingDelta) : '';

  return (
    <header className="cad-topbar">
      <div className="cad-top-left">
        <TopBarFileMenu
          io={io}
          isOpen={openMenu === 'file'}
          onToggle={() => setOpenMenu((m) => (m === 'file' ? null : 'file'))}
          onClose={() => setOpenMenu(null)}
          saveScsWithLayout={props.saveScsWithLayout}
          onToggleSaveScsWithLayout={props.onToggleSaveScsWithLayout}
          showToast={props.showToast}
        />

        <div className="cad-sep" />

        <button
          type="button"
          className="cad-btn cad-icon-btn"
          disabled={!history.canUndo()}
          title={history.undoLabel() ?? 'Отменить'}
          aria-label="Отменить"
          onClick={() => controller.undo()}
        >
          <UndoIcon />
        </button>
        <button
          type="button"
          className="cad-btn cad-icon-btn"
          disabled={!history.canRedo()}
          title={history.redoLabel() ?? 'Повторить'}
          aria-label="Повторить"
          onClick={() => controller.redo()}
        >
          <RedoIcon />
        </button>

        <div className="cad-sep" />

        <div className="cad-brand">
          <img src={props.themeMode === 'dark' ? logoDarkUrl : logoUrl} alt="" className="cad-brand-logo" />
          <span>OSTIS Studio</span>
        </div>

        <span className="cad-doc-tab" title={io.docName}>
          {io.docName}
        </span>
      </div>

      <div className="cad-top-right">
        {ostis !== undefined && (
          <button
            type="button"
            className={`cad-btn ostis-pill ${props.panelOpen && props.panelTab === 'ostis' ? 'active' : ''}`}
            aria-pressed={props.panelOpen && props.panelTab === 'ostis'}
            title={`sc-server: ${formatConnectionStatusLabel(ostis.status)} (${ostis.endpointUrl})`}
            onClick={() => togglePanel('ostis')}
          >
            <span className={`ostis-dot ostis-dot-${ostis.status}`} aria-hidden="true" />
            <ServerIcon />
            <span className="ostis-pill-label">База знаний</span>
            {ostis.status === 'connected' && ostisDeltaBadge.length > 0 && (
              <span className="cad-count ostis-delta-pill">{ostisDeltaBadge}</span>
            )}
          </button>
        )}
        <button
          type="button"
          className={`cad-btn ${props.panelOpen && props.panelTab === 'inspector' ? 'active' : ''}`}
          aria-pressed={props.panelOpen && props.panelTab === 'inspector'}
          onClick={() => togglePanel('inspector')}
        >
          <PropertiesIcon />
          <span>Свойства</span>
          {selectedCount > 0 && <span className="cad-count">{selectedCount}</span>}
        </button>
        <button
          type="button"
          className={`cad-btn ${props.panelOpen && props.panelTab === 'scs' ? 'active' : ''}`}
          aria-pressed={props.panelOpen && props.panelTab === 'scs'}
          onClick={() => togglePanel('scs')}
        >
          <CodeIcon />
          <span>SCs</span>
        </button>
        <button
          type="button"
          className={`cad-btn ${props.panelOpen && props.panelTab === 'spec' ? 'active' : ''}`}
          aria-pressed={props.panelOpen && props.panelTab === 'spec'}
          title="Спецификация стандарта OSTIS 0.10"
          onClick={() => togglePanel('spec')}
        >
          <BookIcon />
          <span>Стандарт 0.10</span>
        </button>

        <div className="cad-sep" />

        <TopBarViewMenu
          controller={controller}
          isOpen={openMenu === 'settings'}
          onToggle={() => setOpenMenu((m) => (m === 'settings' ? null : 'settings'))}
          onClose={() => setOpenMenu(null)}
          zoomPercent={props.zoomPercent}
          gridStyle={props.gridStyle}
          onSetGridStyle={props.onSetGridStyle}
          themeMode={props.themeMode}
          onToggleTheme={props.onToggleTheme}
          compactScsImport={props.compactScsImport}
          onToggleCompactScsImport={props.onToggleCompactScsImport}
          hideDictionaryNodes={props.hideDictionaryNodes}
          redundantDictCount={props.redundantDictCount}
          onToggleHideDictionaryNodes={props.onToggleHideDictionaryNodes}
          counts={props.counts}
          {...(props.activeToolHint !== undefined ? { activeToolHint: props.activeToolHint } : {})}
          showToast={props.showToast}
        />

        <button
          type="button"
          className={`cad-btn cad-icon-btn ${props.isFullscreen ? 'active' : ''}`}
          aria-pressed={props.isFullscreen}
          title={props.isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
          aria-label={props.isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
          onClick={props.onToggleFullscreen}
        >
          {props.isFullscreen ? <FullscreenExitIcon /> : <FullscreenEnterIcon />}
        </button>
      </div>
    </header>
  );
}
