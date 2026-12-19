/*
 * Right-panel SCs live export tab: generates canonical OSTIS 0.10 SCs text from the current
 * document revision, surfaces export warnings, and offers clipboard copy / file download.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ScgDocument } from '../core/model.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES, writeScs } from '../serialization/scs/write.ts';

const MAX_SHOWN_WARNINGS = 12;

interface ScsPreviewTabProps {
  readonly doc: ScgDocument;
  readonly revision: number;
  readonly mapStandardKeynodes?: boolean;
  readonly onToggleMapStandardKeynodes?: () => void;
  readonly includeLayout?: boolean;
  readonly onToggleIncludeLayout?: () => void;
  readonly onDownloadScs: (text: string) => void;
  readonly onToast: (msg: string) => void;
}

/** Right-panel tab displaying live OSTIS 0.10 SCs output, warnings, and copy/download controls. */
export function ScsPreviewTab({
  doc,
  revision,
  mapStandardKeynodes = DEFAULT_MAP_STANDARD_KEYNODES,
  onToggleMapStandardKeynodes,
  includeLayout: controlledIncludeLayout,
  onToggleIncludeLayout,
  onDownloadScs,
  onToast,
}: ScsPreviewTabProps) {
  const [copied, setCopied] = useState(false);
  const [localIncludeLayout, setLocalIncludeLayout] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const includeLayout = onToggleIncludeLayout !== undefined ? (controlledIncludeLayout ?? false) : localIncludeLayout;
  const toggleIncludeLayout = (): void => {
    if (onToggleIncludeLayout !== undefined) onToggleIncludeLayout();
    else setLocalIncludeLayout((v) => !v);
  };

  const scsResult = useMemo(
    () => writeScs(doc, { mapStandardKeynodes, includeLayout }),
    // `revision` invalidates when `doc` is mutated in place across commands.
    [doc, revision, mapStandardKeynodes, includeLayout],
  );

  const handleCopyScs = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopied(true);
      onToast('SCs скопирован в буфер обмена');
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1500);
    } catch {
      if (!mountedRef.current) return;
      onToast('Не удалось скопировать в буфер');
    }
  };

  const hiddenWarningsCount = Math.max(0, scsResult.warnings.length - MAX_SHOWN_WARNINGS);

  return (
    <div className="panel-body scs-tab">
      <div className="scs-actions">
        <button type="button" className="secondary-btn" onClick={() => void handleCopyScs(scsResult.text)}>
          {copied ? 'Скопировано' : 'Копировать'}
        </button>
        <button type="button" className="primary-btn" onClick={() => onDownloadScs(scsResult.text)}>
          Скачать .scs
        </button>
      </div>

      {onToggleMapStandardKeynodes !== undefined && (
        <label className="checkbox-row scs-option-row">
          <input type="checkbox" checked={mapStandardKeynodes} onChange={onToggleMapStandardKeynodes} />
          <span>Подставлять ключевые узлы OSTIS (nrel_*, rrel_*, lang_*)</span>
        </label>
      )}
      <label className="checkbox-row scs-option-row">
        <input type="checkbox" checked={includeLayout} onChange={toggleIncludeLayout} />
        <span>Включить раскладку SCg (@ostis-studio-layout)</span>
      </label>

      {scsResult.warnings.length > 0 && (
        <details className="warnings-box">
          <summary>Предупреждения экспорта ({scsResult.warnings.length})</summary>
          <ul>
            {scsResult.warnings.slice(0, MAX_SHOWN_WARNINGS).map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
            {hiddenWarningsCount > 0 && <li>… и ещё {hiddenWarningsCount}</li>}
          </ul>
        </details>
      )}

      <pre className="scs-code">{scsResult.text || '// Документ пуст'}</pre>
    </div>
  );
}
