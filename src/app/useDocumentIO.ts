/*
 * Thin React document input/output hook: manages open filename/encoding state, browser file
 * downloads, hidden `<input type="file">`, and toast notifications. All codec & layout
 * orchestration lives in headless `documentIoService.ts`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScgDocument } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';
import { LIGHT_THEME, type RenderTheme } from '../rendering/alphabet.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES } from '../serialization/scs/write.ts';
import type { ByteEncodingName } from '../serialization/text/encoding.ts';
import {
  createEmptyDocumentResult,
  decodeDocumentBytes,
  decodeSampleDocument,
  decodeScsDocument,
  documentBaseName,
  encodeGwfDocument,
  encodeScsDocument,
  type LoadedDocumentResult,
} from './documentIoService.ts';
import { exportSceneToPngBlob, exportSceneToSvgText } from './imageExport.ts';
import { BUILTIN_SAMPLES, fetchSampleBytes } from './samples.ts';

const DOWNLOAD_REVOKE_DELAY_MS = 10_000;

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Public React I/O controller interface exposed by `useDocumentIO` to `TopBar` and `App`. */
export interface DocumentIO {
  readonly docName: string;
  readonly saveEncoding: ByteEncodingName;
  setSaveEncoding(encoding: ByteEncodingName): void;
  readonly selectedSampleId: string;
  loadSample(sampleId: string): Promise<void>;
  loadScsText(text: string, fileName?: string): void;
  openFile(file: File): Promise<void>;
  newDocument(): void;
  saveGwf(): void;
  saveScsFile(): void;
  downloadScs(text: string): void;
  exportSvg(): void;
  exportPng(): Promise<void>;
  /** Hidden file input ref; its `onChange` routes to `openFile`. */
  readonly fileInputRef: React.RefObject<HTMLInputElement | null>;
}

/** Thin React hook binding browser file inputs, downloads, and toasts to `documentIoService.ts`. */
export function useDocumentIO(
  controller: EditorController,
  showToast: (message: string) => void,
  mapStandardKeynodes = DEFAULT_MAP_STANDARD_KEYNODES,
  compactScsImport = true,
  saveScsWithLayout = true,
  theme: RenderTheme = LIGHT_THEME,
  hiddenIds?: ReadonlySet<string>,
  computeHiddenIds?: (doc: ScgDocument) => ReadonlySet<string>,
): DocumentIO {
  const [docName, setDocName] = useState('untitled.scs');
  const [saveEncoding, setSaveEncoding] = useState<ByteEncodingName>('utf-8');
  const [selectedSampleId, setSelectedSampleId] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const isExportingPngRef = useRef(false);
  const downloadCleanupsRef = useRef<Set<() => void>>(new Set());
  const showToastRef = useRef(showToast);
  const computeHiddenIdsRef = useRef(computeHiddenIds);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  useEffect(() => {
    computeHiddenIdsRef.current = computeHiddenIds;
  }, [computeHiddenIds]);

  useEffect(() => {
    mountedRef.current = true;
    const cleanups = downloadCleanupsRef.current;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      for (const cleanup of [...cleanups]) cleanup();
      cleanups.clear();
    };
  }, []);

  const triggerDownload = useCallback((bytes: Uint8Array | string | Blob, fileName: string, mimeType: string): void => {
    const blob =
      bytes instanceof Blob
        ? bytes
        : new Blob([typeof bytes === 'string' ? bytes : new Uint8Array(bytes)], { type: mimeType });
    const url = URL.createObjectURL(blob);
    let scheduled = false;
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.style.display = 'none';
      const host = document.body ?? document.documentElement;
      host.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (downloadCleanupsRef.current.delete(cleanup)) {
          URL.revokeObjectURL(url);
        }
      };
      downloadCleanupsRef.current.add(cleanup);
      timer = setTimeout(cleanup, DOWNLOAD_REVOKE_DELAY_MS);
      scheduled = true;
    } finally {
      if (!scheduled) URL.revokeObjectURL(url);
    }
  }, []);

  const beginLoadOperation = useCallback((): { seq: number; signal: AbortSignal } => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const seq = ++loadSeqRef.current;
    return { seq, signal: ac.signal };
  }, []);

  const cancelPendingLoads = useCallback((): void => {
    loadSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const isCurrentLoad = useCallback(
    (seq: number, signal?: AbortSignal): boolean =>
      mountedRef.current && loadSeqRef.current === seq && !(signal?.aborted ?? false),
    [],
  );

  const applyLoaded = useCallback(
    (loaded: LoadedDocumentResult, fit: boolean, notifyToast: boolean): void => {
      const nextHidden = computeHiddenIdsRef.current?.(loaded.document);
      controller.loadDocument(loaded.document, fit, nextHidden);
      setDocName(loaded.fileName);
      setSaveEncoding(loaded.encoding);
      if (notifyToast) showToastRef.current(loaded.toastMessage);
    },
    [controller],
  );

  // Auto-open the default sample on startup so the canvas starts with valid OSTIS 0.10 SCg.
  useEffect(() => {
    const sample = BUILTIN_SAMPLES[0];
    if (sample === undefined) return;
    const { seq, signal } = beginLoadOperation();
    void fetchSampleBytes(sample.url, undefined, signal)
      .then((bytes) => {
        if (!isCurrentLoad(seq, signal)) return;
        const loaded = decodeSampleDocument(sample.format, bytes, sample.fileName, true);
        applyLoaded(loaded, true, false);
        setSelectedSampleId(sample.id);
      })
      .catch((err) => {
        if (!isCurrentLoad(seq, signal) || isAbortError(err)) return;
        setDocName('untitled.scs');
        setSelectedSampleId('');
        showToastRef.current('Не удалось загрузить стартовый пример — открыт пустой документ');
      });
    return () => {
      if (abortRef.current?.signal === signal) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [applyLoaded, beginLoadOperation, controller, isCurrentLoad]);

  const loadScsText = useCallback(
    (text: string, fileName = 'spec_example.scs'): void => {
      cancelPendingLoads();
      try {
        applyLoaded(decodeScsDocument(text, fileName, compactScsImport), true, true);
        setSelectedSampleId('');
      } catch (err) {
        showToastRef.current(err instanceof Error ? err.message : 'Ошибка разбора SCs');
      }
    },
    [applyLoaded, cancelPendingLoads, compactScsImport],
  );

  const loadSample = useCallback(
    async (sampleId: string): Promise<void> => {
      const sample = BUILTIN_SAMPLES.find((s) => s.id === sampleId);
      if (sample === undefined) return;
      const { seq, signal } = beginLoadOperation();
      try {
        const bytes = await fetchSampleBytes(sample.url, undefined, signal);
        if (!isCurrentLoad(seq, signal)) return;
        const loaded = decodeSampleDocument(sample.format, bytes, sample.fileName, compactScsImport);
        applyLoaded(loaded, true, true);
        setSelectedSampleId(sample.id);
      } catch (err) {
        if (!isCurrentLoad(seq, signal) || isAbortError(err)) return;
        showToastRef.current(err instanceof Error ? err.message : 'Ошибка загрузки примера');
      }
    },
    [applyLoaded, beginLoadOperation, compactScsImport, isCurrentLoad],
  );

  const openFile = useCallback(
    async (file: File): Promise<void> => {
      const { seq, signal } = beginLoadOperation();
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!isCurrentLoad(seq, signal)) return;
        applyLoaded(decodeDocumentBytes(bytes, file.name, compactScsImport), true, true);
        setSelectedSampleId('');
      } catch (err) {
        if (!isCurrentLoad(seq, signal) || isAbortError(err)) return;
        showToastRef.current(err instanceof Error ? err.message : 'Не удалось прочитать файл');
      }
    },
    [applyLoaded, beginLoadOperation, compactScsImport, isCurrentLoad],
  );

  const newDocument = useCallback((): void => {
    cancelPendingLoads();
    applyLoaded(createEmptyDocumentResult(), false, true);
    setSelectedSampleId('');
  }, [applyLoaded, cancelPendingLoads]);

  const saveGwf = useCallback((): void => {
    try {
      const encoded = encodeGwfDocument(controller.getDocument(), docName, saveEncoding);
      triggerDownload(encoded.bytes, encoded.fileName, encoded.mimeType);
      showToastRef.current(encoded.toastMessage);
    } catch (err) {
      showToastRef.current(err instanceof Error ? err.message : 'Ошибка сохранения GWF');
    }
  }, [controller, docName, saveEncoding, triggerDownload]);

  const downloadScs = useCallback(
    (text: string): void => {
      try {
        const name = `${documentBaseName(docName)}.scs`;
        triggerDownload(text, name, 'text/plain;charset=utf-8');
        showToastRef.current(`Экспортирован ${name}`);
      } catch (err) {
        showToastRef.current(err instanceof Error ? err.message : 'Ошибка скачивания SCs');
      }
    },
    [docName, triggerDownload],
  );

  const saveScsFile = useCallback((): void => {
    try {
      const encoded = encodeScsDocument(controller.getDocument(), docName, {
        mapStandardKeynodes,
        includeLayout: saveScsWithLayout,
      });
      triggerDownload(encoded.text, encoded.fileName, encoded.mimeType);
      showToastRef.current(encoded.toastMessage);
    } catch (err) {
      showToastRef.current(err instanceof Error ? err.message : 'Ошибка экспорта SCs');
    }
  }, [controller, docName, mapStandardKeynodes, saveScsWithLayout, triggerDownload]);

  const exportSvg = useCallback((): void => {
    try {
      const { svg, width, height } = exportSceneToSvgText(controller.getDocument(), controller.getGeometry(), {
        theme,
        ...(hiddenIds !== undefined ? { hiddenIds } : {}),
      });
      const outName = `${documentBaseName(docName)}.svg`;
      triggerDownload(svg, outName, 'image/svg+xml;charset=utf-8');
      showToastRef.current(`Экспортирован ${outName} (${width}×${height} вектор)`);
    } catch (err) {
      showToastRef.current(err instanceof Error ? err.message : 'Ошибка экспорта SVG');
    }
  }, [controller, docName, hiddenIds, theme, triggerDownload]);

  const exportPng = useCallback(async (): Promise<void> => {
    if (isExportingPngRef.current) return;
    isExportingPngRef.current = true;
    try {
      const { blob, width, height, scale } = await exportSceneToPngBlob(
        controller.getDocument(),
        controller.getGeometry(),
        { theme, ...(hiddenIds !== undefined ? { hiddenIds } : {}) },
      );
      if (!mountedRef.current) return;
      const outName = `${documentBaseName(docName)}.png`;
      triggerDownload(blob, outName, 'image/png');
      showToastRef.current(`Экспортирован ${outName} (${width}×${height} px, ${scale.toFixed(1)}×)`);
    } catch (err) {
      if (!mountedRef.current) return;
      showToastRef.current(err instanceof Error ? err.message : 'Ошибка экспорта PNG');
    } finally {
      isExportingPngRef.current = false;
    }
  }, [controller, docName, hiddenIds, theme, triggerDownload]);

  return {
    docName,
    saveEncoding,
    setSaveEncoding,
    selectedSampleId,
    loadSample,
    loadScsText,
    openFile,
    newDocument,
    saveGwf,
    saveScsFile,
    downloadScs,
    exportSvg,
    exportPng,
    fileInputRef,
  };
}
