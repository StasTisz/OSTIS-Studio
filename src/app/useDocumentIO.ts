/*
 * Thin React document input/output hook: manages open filename/encoding state, browser file
 * downloads, hidden `<input type="file">`, and toast notifications. All codec & layout
 * orchestration lives in headless `documentIoService.ts`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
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

function triggerDownload(bytes: Uint8Array | string | Blob, fileName: string, mimeType: string): void {
  const blob =
    bytes instanceof Blob
      ? bytes
      : new Blob([typeof bytes === 'string' ? bytes : new Uint8Array(bytes)], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
): DocumentIO {
  const initialSample = BUILTIN_SAMPLES[0];
  const [docName, setDocName] = useState(initialSample?.fileName ?? 'kr_variant_100.gwf');
  const [saveEncoding, setSaveEncoding] = useState<ByteEncodingName>('utf-8');
  const [selectedSampleId, setSelectedSampleId] = useState(initialSample?.id ?? 'kr_variant_100_gwf');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const applyLoaded = useCallback(
    (loaded: LoadedDocumentResult, fit: boolean, notifyToast: boolean): void => {
      controller.loadDocument(loaded.document, fit);
      setDocName(loaded.fileName);
      setSaveEncoding(loaded.encoding);
      if (notifyToast) showToast(loaded.toastMessage);
    },
    [controller, showToast],
  );

  // Auto-open the default sample on startup so the canvas starts with valid OSTIS 0.10 SCg.
  useEffect(() => {
    const sample = BUILTIN_SAMPLES[0];
    if (sample === undefined) return;
    let cancelled = false;
    void fetchSampleBytes(sample.url)
      .then((bytes) => {
        if (cancelled) return;
        const loaded = decodeSampleDocument(sample.format, bytes, sample.fileName, true);
        controller.loadDocument(loaded.document, true);
        setDocName(loaded.fileName);
        setSaveEncoding(loaded.encoding);
      })
      .catch(() => {
        // Keep the empty document if the sample fetch fails.
      });
    return () => {
      cancelled = true;
    };
  }, [controller]);

  const loadScsText = useCallback(
    (text: string, fileName = 'spec_example.scs'): void => {
      try {
        applyLoaded(decodeScsDocument(text, fileName, compactScsImport), true, true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ошибка разбора SCs');
      }
    },
    [applyLoaded, compactScsImport, showToast],
  );

  const loadSample = useCallback(
    async (sampleId: string): Promise<void> => {
      setSelectedSampleId(sampleId);
      const sample = BUILTIN_SAMPLES.find((s) => s.id === sampleId);
      if (sample === undefined) return;
      try {
        const bytes = await fetchSampleBytes(sample.url);
        applyLoaded(decodeSampleDocument(sample.format, bytes, sample.fileName, compactScsImport), true, true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ошибка загрузки примера');
      }
    },
    [applyLoaded, compactScsImport, showToast],
  );

  const openFile = useCallback(
    async (file: File): Promise<void> => {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        applyLoaded(decodeDocumentBytes(bytes, file.name, compactScsImport), true, true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Не удалось прочитать файл');
      }
    },
    [applyLoaded, compactScsImport, showToast],
  );

  const newDocument = useCallback((): void => {
    applyLoaded(createEmptyDocumentResult(), false, true);
  }, [applyLoaded]);

  const saveGwf = useCallback((): void => {
    try {
      const encoded = encodeGwfDocument(controller.getDocument(), docName, saveEncoding);
      triggerDownload(encoded.bytes, encoded.fileName, encoded.mimeType);
      showToast(encoded.toastMessage);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка сохранения GWF');
    }
  }, [controller, docName, saveEncoding, showToast]);

  const downloadScs = useCallback(
    (text: string): void => {
      const name = `${documentBaseName(docName)}.scs`;
      triggerDownload(text, name, 'text/plain;charset=utf-8');
      showToast(`Экспортирован ${name}`);
    },
    [docName, showToast],
  );

  const saveScsFile = useCallback((): void => {
    try {
      const encoded = encodeScsDocument(controller.getDocument(), docName, {
        mapStandardKeynodes,
        includeLayout: saveScsWithLayout,
      });
      triggerDownload(encoded.text, encoded.fileName, encoded.mimeType);
      showToast(encoded.toastMessage);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка экспорта SCs');
    }
  }, [controller, docName, mapStandardKeynodes, saveScsWithLayout, showToast]);

  const exportSvg = useCallback((): void => {
    try {
      const { svg, width, height } = exportSceneToSvgText(controller.getDocument(), controller.getGeometry(), {
        theme,
        ...(hiddenIds !== undefined ? { hiddenIds } : {}),
      });
      const outName = `${documentBaseName(docName)}.svg`;
      triggerDownload(svg, outName, 'image/svg+xml;charset=utf-8');
      showToast(`Экспортирован ${outName} (${width}×${height} вектор)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка экспорта SVG');
    }
  }, [controller, docName, hiddenIds, showToast, theme]);

  const exportPng = useCallback(async (): Promise<void> => {
    try {
      const { blob, width, height, scale } = await exportSceneToPngBlob(
        controller.getDocument(),
        controller.getGeometry(),
        { theme, ...(hiddenIds !== undefined ? { hiddenIds } : {}) },
      );
      const outName = `${documentBaseName(docName)}.png`;
      triggerDownload(blob, outName, 'image/png');
      showToast(`Экспортирован ${outName} (${width}×${height} px, ${scale.toFixed(1)}×)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка экспорта PNG');
    }
  }, [controller, docName, hiddenIds, showToast, theme]);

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
