/*
 * Docked top bar: file menu (open/save/export, encoding, samples), undo/redo, document tab,
 * panel toggles, view settings menu and fullscreen. Menu state is local; a global pointerdown
 * listener closes the menus on outside clicks.
 */

import { useEffect, useState } from 'react';
import type { ByteEncodingName } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';
import type { GridStyle } from '../rendering/renderer.ts';
import { BUILTIN_SAMPLES } from './samples.ts';
import type { DocumentIO } from './useDocumentIO.ts';
import logoUrl from '../../assets/logo.png';
import logoDarkUrl from '../../assets/logo_dark.png';
import type { RightPanelTab } from './InspectorPanel.tsx';
import {
  BookIcon,
  ChevronIcon,
  CodeIcon,
  FullscreenEnterIcon,
  FullscreenExitIcon,
  PropertiesIcon,
  RedoIcon,
  SettingsIcon,
  UndoIcon,
} from './icons.tsx';

export interface ElementCounts {
  readonly nodes: number;
  readonly pairs: number;
  readonly buses: number;
  readonly contours: number;
}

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
  readonly showToast: (message: string) => void;
}

export function TopBar(props: TopBarProps) {
  const { controller, io } = props;
  const [openMenu, setOpenMenu] = useState<'file' | 'settings' | null>(null);
  const history = controller.getHistory();
  const touchMode = controller.getTouchMode();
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

  const togglePanel = (tab: PanelTab): void => props.onTogglePanel(tab);

  return (
    <header className="cad-topbar">
      <div className="cad-top-left">
        <div className="menu-wrap">
          <button
            type="button"
            className={`office-file-btn ${openMenu === 'file' ? 'active' : ''}`}
            title={`Файл и экспорт (${io.docName})`}
            onClick={() => setOpenMenu((m) => (m === 'file' ? null : 'file'))}
          >
            <span>Файл</span>
            <ChevronIcon />
          </button>
          {openMenu === 'file' && (
            <div className="menu-popover" role="menu">
              <div className="menu-doc-title" title={io.docName}>
                {io.docName}
              </div>
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  io.newDocument();
                  setOpenMenu(null);
                }}
              >
                Новый документ
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  io.fileInputRef.current?.click();
                  setOpenMenu(null);
                }}
              >
                Открыть .gwf / .scs…
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  io.saveGwf();
                  setOpenMenu(null);
                }}
              >
                <span>Сохранить .gwf</span>
                <span className="menu-badge menu-badge-deprecated">устарел</span>
              </button>
              <div className="menu-item-split">
                <button
                  type="button"
                  className="menu-item menu-item-grow"
                  onClick={() => {
                    io.saveScsFile();
                    setOpenMenu(null);
                  }}
                >
                  Сохранить .scs
                </button>
                <label
                  className="menu-inline-check"
                  title="Добавляет в конец .scs комментарий @ostis-studio-layout:v1 (координаты, шины, клоны). sc-builder его игнорирует."
                >
                  <span>раскладка</span>
                  <input
                    type="checkbox"
                    checked={props.saveScsWithLayout}
                    onChange={() => {
                      const next = !props.saveScsWithLayout;
                      props.onToggleSaveScsWithLayout();
                      props.showToast(
                        next ? 'Раскладка SCg будет сохраняться в .scs' : 'Экспорт .scs без комментария раскладки',
                      );
                    }}
                  />
                </label>
              </div>
              <div className="divider" />
              <button
                type="button"
                className="menu-item"
                title="Сохранить векторную копию графа в формате SVG (точно как на холсте)"
                onClick={() => {
                  io.exportSvg();
                  setOpenMenu(null);
                }}
              >
                <span>Экспорт SVG</span>
                <span className="menu-badge">вектор</span>
              </button>
              <button
                type="button"
                className="menu-item"
                title="Сохранить растровое изображение высокого разрешения (до 4× HiDPI)"
                onClick={() => {
                  void io.exportPng();
                  setOpenMenu(null);
                }}
              >
                <span>Экспорт PNG</span>
                <span className="menu-badge">4× HD</span>
              </button>
              <div className="divider" />
              <label className="menu-field">
                <span>Кодировка .gwf</span>
                <select
                  className="bar-select"
                  aria-label="Кодировка .gwf"
                  value={io.saveEncoding}
                  onChange={(e) => io.setSaveEncoding(e.target.value as ByteEncodingName)}
                >
                  <option value="windows-1251">windows-1251</option>
                  <option value="utf-8">UTF-8</option>
                </select>
              </label>
              <label className="menu-field">
                <span>Примеры</span>
                <select
                  className="bar-select"
                  aria-label="Примеры"
                  value={io.selectedSampleId}
                  onChange={(e) => {
                    void io.loadSample(e.target.value);
                    setOpenMenu(null);
                  }}
                >
                  {BUILTIN_SAMPLES.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </div>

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
        <button
          type="button"
          className={`cad-btn ${props.panelOpen && props.panelTab === 'inspector' ? 'active' : ''}`}
          onClick={() => togglePanel('inspector')}
        >
          <PropertiesIcon />
          <span>Свойства</span>
          {selectedCount > 0 && <span className="cad-count">{selectedCount}</span>}
        </button>
        <button
          type="button"
          className={`cad-btn ${props.panelOpen && props.panelTab === 'scs' ? 'active' : ''}`}
          onClick={() => togglePanel('scs')}
        >
          <CodeIcon />
          <span>SCs</span>
        </button>
        <button
          type="button"
          className={`cad-btn ${props.panelOpen && props.panelTab === 'spec' ? 'active' : ''}`}
          title="Спецификация стандарта OSTIS 0.10"
          onClick={() => togglePanel('spec')}
        >
          <BookIcon />
          <span>Стандарт 0.10</span>
        </button>

        <div className="cad-sep" />

        <div className="menu-wrap">
          <button
            type="button"
            className={`cad-btn cad-icon-btn ${openMenu === 'settings' ? 'active' : ''}`}
            title="Параметры и вид"
            aria-label="Параметры и вид"
            onClick={() => setOpenMenu((m) => (m === 'settings' ? null : 'settings'))}
          >
            <SettingsIcon />
          </button>
          {openMenu === 'settings' && (
            <div className="menu-popover right" role="menu">
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  controller.fitToDocument();
                  setOpenMenu(null);
                }}
              >
                <span>Показать весь граф</span>
                <span className="menu-badge">{props.zoomPercent}%</span>
              </button>
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  controller.applyAutoLayout();
                  setOpenMenu(null);
                  props.showToast('Автораскладка применена');
                }}
              >
                <span>Автораскладка графа</span>
                <span className="menu-badge">SCg</span>
              </button>
              <button
                type="button"
                className={`menu-item ${touchMode === 'draw' ? 'active' : ''}`}
                onClick={() => controller.setTouchMode(touchMode === 'pan' ? 'draw' : 'pan')}
              >
                <span>Один палец</span>
                <span className="menu-badge">{touchMode === 'pan' ? 'Панорама' : 'Инструмент'}</span>
              </button>
              <div className="menu-segment-row">
                <span>Разметка</span>
                <div className="seg-group" role="group" aria-label="Разметка холста">
                  <button
                    type="button"
                    className={`seg-btn ${props.gridStyle === 'lines' ? 'active' : ''}`}
                    onClick={() => props.onSetGridStyle('lines')}
                  >
                    Клетка
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${props.gridStyle === 'dots' ? 'active' : ''}`}
                    onClick={() => props.onSetGridStyle('dots')}
                  >
                    Точки
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${props.gridStyle === 'none' ? 'active' : ''}`}
                    onClick={() => props.onSetGridStyle('none')}
                  >
                    Нет
                  </button>
                </div>
              </div>
              <button type="button" className="menu-item" onClick={props.onToggleTheme}>
                <span>Тема</span>
                <span className="menu-badge">{props.themeMode === 'light' ? 'Светлая' : 'Тёмная'}</span>
              </button>
              <button
                type="button"
                className="menu-item"
                title="Компактный: имена nrel_main_idtf в узлах и шины для хабов. Подробный: все тройки nrel_main_idtf на холсте."
                onClick={() => {
                  const next = !props.compactScsImport;
                  props.onToggleCompactScsImport();
                  props.showToast(
                    next ? 'Импорт SCs: компактный граф (имена в узлах)' : 'Импорт SCs: подробный граф (все тройки)',
                  );
                }}
              >
                <span>Импорт SCs</span>
                <span className="menu-badge">{props.compactScsImport ? 'Компактный' : 'Подробный'}</span>
              </button>
              <button
                type="button"
                className="menu-item"
                title="Скрыть на холсте изолированные корневые декларации узлов, уже отображённых внутри контуров (не меняет документ и SCs)."
                onClick={() => {
                  const next = !props.hideDictionaryNodes;
                  props.onToggleHideDictionaryNodes();
                  props.showToast(
                    next ? 'Словарные корневые узлы скрыты на холсте' : 'Словарные корневые узлы показаны на холсте',
                  );
                }}
              >
                <span>Словарные узлы</span>
                <span className="menu-badge">
                  {props.hideDictionaryNodes ? 'Скрыты' : 'Показаны'}
                  {props.redundantDictCount > 0 ? ` (${props.redundantDictCount})` : ''}
                </span>
              </button>
              <div className="divider" />
              <div className="menu-stats">
                Узлы: {props.counts.nodes} · Связи: {props.counts.pairs} · Шины: {props.counts.buses} · Контуры:{' '}
                {props.counts.contours}
              </div>
              {props.activeToolHint !== undefined && <div className="menu-hint">{props.activeToolHint}</div>}
            </div>
          )}
        </div>

        <button
          type="button"
          className={`cad-btn cad-icon-btn ${props.isFullscreen ? 'active' : ''}`}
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
