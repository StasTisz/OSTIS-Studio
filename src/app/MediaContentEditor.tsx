/*
 * Inspector subcomponent for node sc-link content (`empty`, `string`, `url`, `int`, `real`,
 * and binary/media `data`): manages content kind switching, text/URL editing, base64 media
 * upload (up to 8 MB), live image/audio preview, metadata display, and file download.
 */

import { useRef, useState } from 'react';
import { SetContentCommand } from '../core/commands.ts';
import type { ScgContentKind, ScgNode } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';
import { buildContentDataUrl, isImageMimeType } from '../rendering/geometry.ts';

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

const CONTENT_KINDS: readonly { readonly value: ScgContentKind; readonly label: string }[] = [
  { value: 'empty', label: 'Нет содержимого' },
  { value: 'string', label: 'Строка ([...])' },
  { value: 'url', label: 'Ссылка URL ("...")' },
  { value: 'int', label: 'Целое число' },
  { value: 'real', label: 'Вещественное число' },
  { value: 'data', label: 'Медиа / файл (base64)' },
];

interface MediaContentEditorProps {
  readonly controller: EditorController;
  readonly node: ScgNode;
  readonly onToast: (msg: string) => void;
}

function estimateBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, '');
  if (clean.length === 0) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function defaultExtensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower === 'image/jpeg') return '.jpg';
  if (lower === 'image/png') return '.png';
  if (lower === 'image/webp') return '.webp';
  if (lower === 'image/svg+xml') return '.svg';
  if (lower === 'audio/mpeg') return '.mp3';
  if (lower === 'audio/wav') return '.wav';
  if (lower === 'audio/ogg') return '.ogg';
  if (lower === 'application/pdf') return '.pdf';
  return '.bin';
}

function inferMimeFromName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

function nextMimeForKind(node: ScgNode, nextKind: ScgContentKind): string {
  if (nextKind === 'empty') return '';
  if (nextKind === 'url') return 'text/uri-list';
  if (nextKind === 'data') {
    return node.content.kind === 'data' && node.content.mimeType ? node.content.mimeType : 'application/octet-stream';
  }
  return node.content.mimeType && node.content.kind !== 'data' ? node.content.mimeType : 'content/term';
}

/** Inspector editor for `sc-link` content (text, numbers, URLs, and embedded base64 images/audio/files up to 8 MB). */
export function MediaContentEditor({ controller, node, onToast }: MediaContentEditorProps) {
  const [contentSession, setContentSession] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { content } = node;
  const mime = content.mimeType.trim() || 'application/octet-stream';
  const dataUrl = buildContentDataUrl(node);
  const byteSize = estimateBase64Bytes(content.data);
  const isImage = isImageMimeType(mime);
  const isAudio = mime.toLowerCase().startsWith('audio/');
  const contentMergeKey = `content-${node.id}-${contentSession}`;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file === undefined) return;
    if (file.size > MAX_MEDIA_BYTES) {
      onToast('Файл больше 8 МБ — уменьшите размер перед встраиванием в схему');
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const base64 = bytesToBase64(bytes);
    const detectedMime = file.type || inferMimeFromName(file.name);
    controller.executeCommand(
      new SetContentCommand(node.id, {
        kind: 'data',
        mimeType: detectedMime,
        fileName: file.name,
        visible: true,
        data: base64,
      }),
    );
    onToast(`Встроен файл ${file.name} (${formatByteSize(file.size)})`);
  };

  const handleDownload = (): void => {
    if (dataUrl === undefined) return;
    const anchor = document.createElement('a');
    anchor.href = dataUrl;
    anchor.download = content.fileName.trim() || `sc_link_content${defaultExtensionForMime(mime)}`;
    anchor.click();
  };

  return (
    <>
      <label className="field">
        <span>Содержимое (sc-ссылка)</span>
        <select
          value={content.kind}
          onChange={(e) => {
            const kind = e.target.value as ScgContentKind;
            const nextData =
              kind === 'empty' || kind === 'data'
                ? content.kind === 'data' && kind === 'data'
                  ? content.data
                  : ''
                : content.kind === 'data'
                  ? ''
                  : content.data;
            controller.executeCommand(
              new SetContentCommand(node.id, {
                ...content,
                kind,
                mimeType: nextMimeForKind(node, kind),
                data: nextData,
                visible: kind !== 'empty',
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

      {content.kind === 'data' && (
        <div className="media-box">
          <input
            ref={fileInputRef}
            type="file"
            style={{ display: 'none' }}
            onChange={(e) => void handleFileChange(e)}
          />

          {dataUrl !== undefined && isImage && (
            <div className="media-preview-frame">
              <img className="media-thumb" src={dataUrl} alt={content.fileName || 'Встроенное изображение'} />
            </div>
          )}

          {dataUrl !== undefined && isAudio && <audio className="media-audio" controls src={dataUrl} />}

          {dataUrl !== undefined ? (
            <div className="media-meta">
              <span title={content.fileName || undefined}>{content.fileName || 'без имени'}</span>
              <span>
                {mime} · {formatByteSize(byteSize)}
              </span>
            </div>
          ) : (
            <div className="info-banner muted-banner">
              Файл не выбран — загрузите изображение, аудио или другой файл
            </div>
          )}

          <div className="media-actions">
            <button type="button" className="secondary-btn" onClick={() => fileInputRef.current?.click()}>
              {dataUrl !== undefined ? 'Заменить файл…' : 'Выбрать файл…'}
            </button>
            {dataUrl !== undefined && (
              <button type="button" className="secondary-btn" onClick={handleDownload}>
                Скачать
              </button>
            )}
          </div>
        </div>
      )}

      {content.kind !== 'empty' && content.kind !== 'data' && (
        <label className="field">
          <span>{content.kind === 'url' ? 'Адрес ссылки (URL)' : 'Текст или значение'}</span>
          <textarea
            rows={content.kind === 'url' ? 2 : 3}
            value={content.data}
            placeholder={content.kind === 'url' ? 'https://ostis.net' : 'Содержимое sc-ссылки...'}
            onFocus={() => setContentSession((s) => s + 1)}
            onChange={(e) =>
              controller.executeCommand(
                new SetContentCommand(node.id, { ...content, data: e.target.value }, contentMergeKey),
              )
            }
          />
        </label>
      )}

      {content.kind !== 'empty' && (
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={content.visible}
            onChange={(e) =>
              controller.executeCommand(new SetContentCommand(node.id, { ...content, visible: e.target.checked }))
            }
          />
          <span>Показывать карточку на холсте</span>
        </label>
      )}
    </>
  );
}
