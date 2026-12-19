/*
 * Inspector subcomponent for node sc-link content (`empty`, `string`, `url`, `int`, `real`,
 * and binary/media `data`): manages content kind switching, text/URL editing, base64 media
 * upload (up to 8 MB), live image/audio preview, metadata display, and file download.
 */

import { useEffect, useRef, useState } from 'react';
import { SetContentCommand } from '../core/commands.ts';
import type { ScgContentKind, ScgNode } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';
import { buildContentDataUrl, isImageMimeType } from '../rendering/geometry.ts';
import { isValidScsUrlLiteral } from '../serialization/scs/mapping.ts';

const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_REVOKE_DELAY_MS = 10_000;
const INT_CONTENT_RE = /^[+-]?\d+$/;
const REAL_CONTENT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

let nextContentFocusSession = 0;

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
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function defaultExtensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower === 'image/jpeg') return '.jpg';
  if (lower === 'image/png') return '.png';
  if (lower === 'image/gif') return '.gif';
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
  const currentMime = node.content.mimeType.trim();
  if (
    currentMime !== '' &&
    node.content.kind !== 'data' &&
    node.content.kind !== 'url' &&
    currentMime.toLowerCase() !== 'text/uri-list'
  ) {
    return currentMime;
  }
  return 'content/term';
}

function validateScalarContent(kind: ScgContentKind, data: string): string | null {
  const trimmed = data.trim();
  if (trimmed === '') return null;
  if (kind === 'int') {
    return INT_CONTENT_RE.test(trimmed) ? null : 'Введите корректное целое число (например: 42 или -7)';
  }
  if (kind === 'real') {
    if (!REAL_CONTENT_RE.test(trimmed) || !Number.isFinite(Number(trimmed))) {
      return 'Введите корректное вещественное число (например: 3.14 или -1e-3)';
    }
    return null;
  }
  if (kind === 'url') {
    if (!isValidScsUrlLiteral(data)) {
      return 'Укажите корректный URL со схемой (например: https://ostis.net) без переносов и завершающего «\\»';
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === '') return 'Укажите корректный URL со схемой (например: https://ostis.net)';
      return null;
    } catch {
      return 'Укажите корректный URL со схемой (например: https://ostis.net)';
    }
  }
  return null;
}

/** Inspector editor for `sc-link` content (text, numbers, URLs, and embedded base64 images/audio/files up to 8 MB). */
export function MediaContentEditor({ controller, node, onToast }: MediaContentEditorProps) {
  const [contentSession, setContentSession] = useState(() => ++nextContentFocusSession);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const uploadSeqRef = useRef(0);
  const downloadCleanupsRef = useRef<Set<() => void>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    const cleanups = downloadCleanupsRef.current;
    return () => {
      mountedRef.current = false;
      uploadSeqRef.current += 1;
      for (const cleanup of [...cleanups]) cleanup();
      cleanups.clear();
    };
  }, []);

  const { content } = node;
  const rawMime = content.mimeType.trim();
  const mime = MIME_TYPE_RE.test(rawMime) ? rawMime : 'application/octet-stream';
  const dataUrl = buildContentDataUrl(node);
  const byteSize = estimateBase64Bytes(content.data);
  const isImage = isImageMimeType(mime);
  const isAudio = MIME_TYPE_RE.test(mime) && mime.toLowerCase().startsWith('audio/');
  const contentMergeKey = `content-${node.id}-${contentSession}`;
  const scalarError = validateScalarContent(content.kind, content.data);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file === undefined) return;
    if (file.size === 0) {
      onToast('Файл пуст (0 Б) — выберите непустой файл');
      return;
    }
    if (file.size > MAX_MEDIA_BYTES) {
      onToast('Файл больше 8 МБ — уменьшите размер перед встраиванием в схему');
      return;
    }
    const seq = ++uploadSeqRef.current;
    const startDoc = controller.getDocument();
    const targetNodeId = node.id;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (
        !mountedRef.current ||
        uploadSeqRef.current !== seq ||
        controller.getDocument() !== startDoc ||
        !startDoc.elements.has(targetNodeId)
      ) {
        return;
      }
      if (bytes.byteLength === 0) {
        onToast('Файл пуст (0 Б) — выберите непустой файл');
        return;
      }
      if (bytes.byteLength > MAX_MEDIA_BYTES) {
        onToast('Файл больше 8 МБ — уменьшите размер перед встраиванием в схему');
        return;
      }
      const base64 = bytesToBase64(bytes);
      const detectedMime = file.type || inferMimeFromName(file.name);
      controller.executeCommand(
        new SetContentCommand(targetNodeId, {
          kind: 'data',
          mimeType: detectedMime,
          fileName: file.name,
          visible: true,
          data: base64,
        }),
      );
      onToast(`Встроен файл ${file.name} (${formatByteSize(bytes.byteLength)})`);
    } catch (err) {
      if (!mountedRef.current || uploadSeqRef.current !== seq) return;
      onToast(err instanceof Error ? err.message : 'Не удалось прочитать файл');
    }
  };

  const handleDownload = (): void => {
    if (dataUrl === undefined) return;
    let url: string | null = null;
    let scheduled = false;
    try {
      const bytes = base64ToBytes(content.data);
      const blob = new Blob([new Uint8Array(bytes)], { type: mime });
      url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = content.fileName.trim() || `sc_link_content${defaultExtensionForMime(mime)}`;
      anchor.style.display = 'none';
      const host = document.body ?? document.documentElement;
      host.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
      const createdUrl = url;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (downloadCleanupsRef.current.delete(cleanup)) {
          URL.revokeObjectURL(createdUrl);
        }
      };
      downloadCleanupsRef.current.add(cleanup);
      timer = setTimeout(cleanup, DOWNLOAD_REVOKE_DELAY_MS);
      scheduled = true;
    } catch {
      if (url !== null && !scheduled) URL.revokeObjectURL(url);
      onToast('Не удалось декодировать данные файла (некорректный base64)');
    }
  };

  return (
    <>
      <label className="field">
        <span>Содержимое (sc-ссылка)</span>
        <select
          value={content.kind}
          onChange={(e) => {
            uploadSeqRef.current += 1;
            const kind = e.target.value as ScgContentKind;
            const nextData =
              kind === 'empty' || kind === 'data'
                ? content.kind === 'data' && kind === 'data'
                  ? content.data
                  : ''
                : content.kind === 'data'
                  ? ''
                  : content.data;
            const nextFileName = kind === 'data' && content.kind === 'data' ? content.fileName : '';
            controller.executeCommand(
              new SetContentCommand(node.id, {
                ...content,
                kind,
                mimeType: nextMimeForKind(node, kind),
                fileName: nextFileName,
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
            onFocus={() => setContentSession(++nextContentFocusSession)}
            onChange={(e) =>
              controller.executeCommand(
                new SetContentCommand(node.id, { ...content, data: e.target.value }, contentMergeKey),
              )
            }
          />
          {scalarError !== null && <span className="field-error">{scalarError}</span>}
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
