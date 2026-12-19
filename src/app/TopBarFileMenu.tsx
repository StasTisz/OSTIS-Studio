/*
 * File menu popover for `TopBar`: new/open/save (.gwf/.scs), SVG/PNG export,
 * GWF charset selector, and built-in OSTIS 0.10 samples.
 */

import type { ByteEncodingName } from '../serialization/text/encoding.ts';
import { ChevronIcon } from './icons.tsx';
import { BUILTIN_SAMPLES } from './samples.ts';
import type { DocumentIO } from './useDocumentIO.ts';

/** Props for `TopBarFileMenu`. */
export interface TopBarFileMenuProps {
  readonly io: DocumentIO;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly onClose: () => void;
  readonly saveScsWithLayout: boolean;
  readonly onToggleSaveScsWithLayout: () => void;
  readonly showToast: (message: string) => void;
}

/** File menu popover for document creation, `.gwf`/`.scs` open/save, SVG/PNG export, and samples. */
export function TopBarFileMenu({
  io,
  isOpen,
  onToggle,
  onClose,
  saveScsWithLayout,
  onToggleSaveScsWithLayout,
  showToast,
}: TopBarFileMenuProps) {
  return (
    <div className="menu-wrap">
      <button
        type="button"
        className={`office-file-btn ${isOpen ? 'active' : ''}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={`Файл и экспорт (${io.docName})`}
        onClick={onToggle}
      >
        <span>Файл</span>
        <ChevronIcon />
      </button>
      {isOpen && (
        <div className="menu-popover" role="menu">
          <div className="menu-doc-title" title={io.docName}>
            {io.docName}
          </div>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              io.newDocument();
              onClose();
            }}
          >
            Новый документ
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              io.fileInputRef.current?.click();
              onClose();
            }}
          >
            Открыть .gwf / .scs…
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            onClick={() => {
              io.saveGwf();
              onClose();
            }}
          >
            <span>Сохранить .gwf</span>
            <span className="menu-badge menu-badge-deprecated">устарел</span>
          </button>
          <div className="menu-item-split">
            <button
              type="button"
              role="menuitem"
              className="menu-item menu-item-grow"
              onClick={() => {
                io.saveScsFile();
                onClose();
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
                checked={saveScsWithLayout}
                onChange={() => {
                  const next = !saveScsWithLayout;
                  onToggleSaveScsWithLayout();
                  showToast(next ? 'Раскладка SCg будет сохраняться в .scs' : 'Экспорт .scs без комментария раскладки');
                }}
              />
            </label>
          </div>
          <div className="divider" />
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            title="Сохранить векторную копию графа в формате SVG (точно как на холсте)"
            onClick={() => {
              io.exportSvg();
              onClose();
            }}
          >
            <span>Экспорт SVG</span>
            <span className="menu-badge">вектор</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-item"
            title="Сохранить растровое изображение высокого разрешения (до 4× HiDPI)"
            onClick={() => {
              void io.exportPng();
              onClose();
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
                if (e.target.value !== '') {
                  void io.loadSample(e.target.value);
                  onClose();
                }
              }}
            >
              <option value="" disabled>
                Выберите пример…
              </option>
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
  );
}
