/*
 * Right-panel SCs live export tab: generates canonical OSTIS 0.10 SCs text from the current
 * document revision, surfaces export warnings, and offers clipboard copy / file download.
 */

import { useMemo, useState } from 'react';
import type { ScgDocument } from '../core/model.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES, writeScs } from '../serialization/scs/write.ts';

interface ScsPreviewTabProps {
  readonly doc: ScgDocument;
  readonly revision: number;
  readonly mapStandardKeynodes?: boolean;
  readonly onToggleMapStandardKeynodes?: () => void;
  readonly onDownloadScs: (text: string) => void;
  readonly onToast: (msg: string) => void;
}

/** Right-panel tab displaying live OSTIS 0.10 SCs output, warnings, and copy/download controls. */
export function ScsPreviewTab({
  doc,
  revision,
  mapStandardKeynodes = DEFAULT_MAP_STANDARD_KEYNODES,
  onToggleMapStandardKeynodes,
  onDownloadScs,
  onToast,
}: ScsPreviewTabProps) {
  const [copied, setCopied] = useState(false);
  const [includeLayout, setIncludeLayout] = useState(false);

  const scsResult = useMemo(
    () => writeScs(doc, { mapStandardKeynodes, includeLayout }),
    // `revision` invalidates when `doc` is mutated in place across commands.
    [doc, revision, mapStandardKeynodes, includeLayout],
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
        <input type="checkbox" checked={includeLayout} onChange={() => setIncludeLayout((v) => !v)} />
        <span>Включить раскладку SCg (@ostis-studio-layout)</span>
      </label>

      {scsResult.warnings.length > 0 && (
        <details className="warnings-box">
          <summary>Предупреждения экспорта ({scsResult.warnings.length})</summary>
          <ul>
            {scsResult.warnings.slice(0, 12).map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        </details>
      )}

      <pre className="scs-code">{scsResult.text || '// Документ пуст'}</pre>
    </div>
  );
}
