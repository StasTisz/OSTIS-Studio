/*
 * View & settings menu popover for `TopBar`: viewport fit, SCg auto-layout,
 * 1-finger touch mode, canvas grid style, theme, SCs import options, and document stats.
 */

import type { EditorController } from '../input/controller.ts';
import type { GridStyle } from '../rendering/renderer.ts';
import { SettingsIcon } from './icons.tsx';
import type { ElementCounts } from './TopBar.tsx';

/** Props for `TopBarViewMenu`. */
export interface TopBarViewMenuProps {
  readonly controller: EditorController;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly onClose: () => void;
  readonly zoomPercent: number;
  readonly gridStyle: GridStyle;
  readonly onSetGridStyle: (style: GridStyle) => void;
  readonly themeMode: 'light' | 'dark';
  readonly onToggleTheme: () => void;
  readonly compactScsImport: boolean;
  readonly onToggleCompactScsImport: () => void;
  readonly hideDictionaryNodes: boolean;
  readonly redundantDictCount: number;
  readonly onToggleHideDictionaryNodes: () => void;
  readonly counts: ElementCounts;
  readonly activeToolHint?: string;
  readonly showToast: (message: string) => void;
}

/** View & settings popover for camera fit, auto-layout, touch mode, grid, theme, and SCs toggles. */
export function TopBarViewMenu({
  controller,
  isOpen,
  onToggle,
  onClose,
  zoomPercent,
  gridStyle,
  onSetGridStyle,
  themeMode,
  onToggleTheme,
  compactScsImport,
  onToggleCompactScsImport,
  hideDictionaryNodes,
  redundantDictCount,
  onToggleHideDictionaryNodes,
  counts,
  activeToolHint,
  showToast,
}: TopBarViewMenuProps) {
  const touchMode = controller.getTouchMode();

  return (
    <div className="menu-wrap">
      <button
        type="button"
        className={`cad-btn cad-icon-btn ${isOpen ? 'active' : ''}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title="Параметры и вид"
        aria-label="Параметры и вид"
        onClick={onToggle}
      >
        <SettingsIcon />
      </button>
      {isOpen && (
        <div className="menu-popover right" role="menu">
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              controller.fitToDocument();
              onClose();
            }}
          >
            <span>Показать весь граф</span>
            <span className="menu-badge">{zoomPercent}%</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              const applied = controller.applyAutoLayout();
              onClose();
              showToast(applied ? 'Автораскладка применена' : 'Нечего раскладывать — документ пуст');
            }}
          >
            <span>Автораскладка графа</span>
            <span className="menu-badge">SCg</span>
          </button>
          <button
            type="button"
            role="menuitem"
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
                className={`seg-btn ${gridStyle === 'lines' ? 'active' : ''}`}
                aria-pressed={gridStyle === 'lines'}
                onClick={() => onSetGridStyle('lines')}
              >
                Клетка
              </button>
              <button
                type="button"
                className={`seg-btn ${gridStyle === 'dots' ? 'active' : ''}`}
                aria-pressed={gridStyle === 'dots'}
                onClick={() => onSetGridStyle('dots')}
              >
                Точки
              </button>
              <button
                type="button"
                className={`seg-btn ${gridStyle === 'none' ? 'active' : ''}`}
                aria-pressed={gridStyle === 'none'}
                onClick={() => onSetGridStyle('none')}
              >
                Нет
              </button>
            </div>
          </div>
          <button type="button" role="menuitem" className="menu-item" onClick={onToggleTheme}>
            <span>Тема</span>
            <span className="menu-badge">{themeMode === 'light' ? 'Светлая' : 'Тёмная'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            title="Компактный: имена nrel_main_idtf в узлах и шины для хабов. Подробный: все тройки nrel_main_idtf на холсте."
            onClick={() => {
              const next = !compactScsImport;
              onToggleCompactScsImport();
              showToast(
                next ? 'Импорт SCs: компактный граф (имена в узлах)' : 'Импорт SCs: подробный граф (все тройки)',
              );
            }}
          >
            <span>Импорт SCs</span>
            <span className="menu-badge">{compactScsImport ? 'Компактный' : 'Подробный'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            title="Скрыть на холсте изолированные корневые декларации узлов, уже отображённых внутри контуров (не меняет документ и SCs)."
            onClick={() => {
              const next = !hideDictionaryNodes;
              onToggleHideDictionaryNodes();
              showToast(
                next ? 'Словарные корневые узлы скрыты на холсте' : 'Словарные корневые узлы показаны на холсте',
              );
            }}
          >
            <span>Словарные узлы</span>
            <span className="menu-badge">
              {hideDictionaryNodes ? 'Скрыты' : 'Показаны'}
              {redundantDictCount > 0 ? ` (${redundantDictCount})` : ''}
            </span>
          </button>
          <div className="divider" />
          <div className="menu-stats">
            Узлы: {counts.nodes} · Связи: {counts.pairs} · Шины: {counts.buses} · Контуры: {counts.contours}
          </div>
          {activeToolHint !== undefined && <div className="menu-hint">{activeToolHint}</div>}
        </div>
      )}
    </div>
  );
}
