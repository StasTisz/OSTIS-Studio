/*
 * Document input/output hook: the single owner of "which file is open" and "how it is saved".
 * Web implementation — browser download and `<input type="file">`; the Capacitor build will
 * swap `triggerDownload` for the Filesystem/Share plugins without touching the callers.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createDocument } from '../core/document.ts';
import type { ByteEncodingName } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { LIGHT_THEME } from '../rendering/alphabet.ts';
import { readGwf } from '../serialization/gwf/read.ts';
import { writeGwfWithWarnings } from '../serialization/gwf/write.ts';
import { readScs, type ScsReadOptions } from '../serialization/scs/read.ts';
import { DEFAULT_MAP_STANDARD_KEYNODES, writeScs } from '../serialization/scs/write.ts';
import { layoutScgDocument } from '../rendering/layout/index.ts';
import { UTF_8 } from '../serialization/text/encoding.ts';
import { exportSceneToPngBlob, exportSceneToSvgText } from './imageExport.ts';
import { BUILTIN_SAMPLES, fetchSampleBytes, type BuiltinSample } from './samples.ts';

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

function parseSample(sample: BuiltinSample, bytes: Uint8Array, scsOptions: ScsReadOptions) {
  if (sample.format === 'scs') {
    const result = readScs(UTF_8.decode(bytes), scsOptions);
    const restored = result.layoutRestoredIds;
    layoutScgDocument(result.document, restored && restored.size > 0 ? { pinnedIds: restored } : {});
    return { document: result.document, warnings: result.warnings, encoding: 'utf-8' as ByteEncodingName };
  }
  const result = readGwf(bytes);
  return { document: result.document, warnings: result.warnings, encoding: result.document.gwf?.encoding ?? 'utf-8' };
}

function scsReadOptionsFor(compact: boolean): ScsReadOptions {
  return compact ? { foldMainIdtf: true } : { foldMainIdtf: false, hubBusThreshold: 0 };
}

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

  // Auto-open the default sample on startup so the canvas starts with valid OSTIS 0.10 SCg.
  useEffect(() => {
    const sample = BUILTIN_SAMPLES[0];
    if (sample === undefined) return;
    let cancelled = false;
    void fetchSampleBytes(sample.url)
      .then((bytes) => {
        if (cancelled) return;
        const parsed = parseSample(sample, bytes, { foldMainIdtf: true });
        controller.loadDocument(parsed.document, true);
        setDocName(sample.fileName);
        setSaveEncoding(parsed.encoding);
      })
      .catch(() => {
        // Keep the empty document if the sample fetch fails.
      });
    return () => {
      cancelled = true;
    };
  }, [controller]);

  const loadGwfBytes = useCallback(
    (bytes: Uint8Array, fileName: string): void => {
      const { document: loaded, warnings } = readGwf(bytes);
      controller.loadDocument(loaded, true);
      setDocName(fileName);
      setSaveEncoding(loaded.gwf?.encoding ?? 'utf-8');
      showToast(warnings.length > 0 ? `Открыт ${fileName} (предупреждений: ${warnings.length})` : `Открыт ${fileName}`);
    },
    [controller, showToast],
  );

  const loadScsText = useCallback(
    (text: string, fileName = 'spec_example.scs'): void => {
      try {
        const result = readScs(text, scsReadOptionsFor(compactScsImport));
        const restored = result.layoutRestoredIds;
        // Preserve restored `@ostis-studio-layout:v1` coordinates and only lay out unpinned additions.
        layoutScgDocument(result.document, restored && restored.size > 0 ? { pinnedIds: restored } : {});
        controller.loadDocument(result.document, true);
        setDocName(fileName);
        setSaveEncoding('utf-8');
        if (result.hasLayout) {
          showToast(
            result.warnings.length > 0
              ? `Открыт ${fileName} (раскладка восстановлена · предупреждений: ${result.warnings.length})`
              : `Открыт ${fileName} (раскладка восстановлена)`,
          );
        } else {
          showToast(
            result.warnings.length > 0
              ? `Импортирован ${fileName} (предупреждений: ${result.warnings.length})`
              : `Импортирован ${fileName} (${result.document.elements.size} эл.)`,
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ошибка разбора SCs');
      }
    },
    [controller, compactScsImport, showToast],
  );

  const loadSample = useCallback(
    async (sampleId: string): Promise<void> => {
      setSelectedSampleId(sampleId);
      const sample = BUILTIN_SAMPLES.find((s) => s.id === sampleId);
      if (sample === undefined) return;
      try {
        const bytes = await fetchSampleBytes(sample.url);
        const parsed = parseSample(sample, bytes, scsReadOptionsFor(compactScsImport));
        controller.loadDocument(parsed.document, true);
        setDocName(sample.fileName);
        setSaveEncoding(parsed.encoding);
        const verb = sample.format === 'scs' ? 'Импортирован' : 'Открыт';
        showToast(
          parsed.warnings.length > 0
            ? `${verb} ${sample.fileName} (предупреждений: ${parsed.warnings.length})`
            : `${verb} ${sample.fileName}`,
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Ошибка загрузки примера');
      }
    },
    [controller, compactScsImport, showToast],
  );

  const openFile = useCallback(
    async (file: File): Promise<void> => {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (file.name.toLowerCase().endsWith('.scs')) {
          loadScsText(UTF_8.decode(bytes), file.name);
        } else {
          loadGwfBytes(bytes, file.name);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Не удалось прочитать файл');
      }
    },
    [loadGwfBytes, loadScsText, showToast],
  );

  const newDocument = useCallback((): void => {
    controller.loadDocument(createDocument(), false);
    setDocName('untitled.scs');
    setSaveEncoding('utf-8');
    showToast('Создан новый документ');
  }, [controller, showToast]);

  const baseName = useCallback((): string => docName.replace(/\.(gwf|scs)$/i, '') || 'knowledge_base', [docName]);

  const saveGwf = useCallback((): void => {
    try {
      const { bytes, warnings } = writeGwfWithWarnings(controller.getDocument(), { encoding: saveEncoding });
      const outName = `${baseName()}.gwf`;
      triggerDownload(bytes, outName, 'application/xml');
      showToast(
        warnings.length > 0
          ? `Сохранён ${outName} (${saveEncoding}) · предупреждений 0.10→GWF: ${warnings.length} (без потерь используйте .scs)`
          : `Сохранён ${outName} (${saveEncoding})`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка сохранения GWF');
    }
  }, [baseName, controller, saveEncoding, showToast]);

  const downloadScs = useCallback(
    (text: string): void => {
      const name = `${baseName()}.scs`;
      triggerDownload(text, name, 'text/plain;charset=utf-8');
      showToast(`Экспортирован ${name}`);
    },
    [baseName, showToast],
  );

  const saveScsFile = useCallback((): void => {
    try {
      const { text } = writeScs(controller.getDocument(), {
        mapStandardKeynodes,
        includeLayout: saveScsWithLayout,
      });
      downloadScs(text);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка экспорта SCs');
    }
  }, [controller, downloadScs, mapStandardKeynodes, saveScsWithLayout, showToast]);

  const exportSvg = useCallback((): void => {
    try {
      const { svg, width, height } = exportSceneToSvgText(controller.getDocument(), controller.getGeometry(), {
        theme,
        ...(hiddenIds !== undefined ? { hiddenIds } : {}),
      });
      const outName = `${baseName()}.svg`;
      triggerDownload(svg, outName, 'image/svg+xml;charset=utf-8');
      showToast(`Экспортирован ${outName} (${width}×${height} вектор)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка экспорта SVG');
    }
  }, [baseName, controller, hiddenIds, showToast, theme]);

  const exportPng = useCallback(async (): Promise<void> => {
    try {
      const { blob, width, height, scale } = await exportSceneToPngBlob(
        controller.getDocument(),
        controller.getGeometry(),
        { theme, ...(hiddenIds !== undefined ? { hiddenIds } : {}) },
      );
      const outName = `${baseName()}.png`;
      triggerDownload(blob, outName, 'image/png');
      showToast(`Экспортирован ${outName} (${width}×${height} px, ${scale.toFixed(1)}×)`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Ошибка экспорта PNG');
    }
  }, [baseName, controller, hiddenIds, showToast, theme]);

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
