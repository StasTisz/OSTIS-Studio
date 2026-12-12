/*
 * Pure-ES2023 Document I/O application service (GRASP Pure Fabrication).
 * Orchestrates GWF/SCs decoding, auto-layout/pinning, encoding, filename normalization,
 * and user-facing status messages without any React or DOM dependency.
 */

import { createDocument } from '../core/document.ts';
import type { ScgDocument } from '../core/model.ts';
import { layoutScgDocument } from '../rendering/layout/index.ts';
import { readGwf } from '../serialization/gwf/read.ts';
import { writeGwfWithWarnings } from '../serialization/gwf/write.ts';
import { readScs, type ScsReadOptions } from '../serialization/scs/read.ts';
import { writeScs } from '../serialization/scs/write.ts';
import { UTF_8, type ByteEncodingName } from '../serialization/text/encoding.ts';

/** Supported knowledge-base document file formats (`scs` native 0.10 or legacy `gwf`). */
export type DocumentFormat = 'scs' | 'gwf';

/** Decoded document, detected format metadata, warnings, and status toast from `decodeDocumentBytes` and format decoders. */
export interface LoadedDocumentResult {
  readonly document: ScgDocument;
  readonly fileName: string;
  readonly encoding: ByteEncodingName;
  readonly warnings: readonly string[];
  readonly hasLayout: boolean;
  readonly toastMessage: string;
}

/** Serialized legacy GWF byte buffer and export metadata from `encodeGwfDocument`. */
export interface EncodedGwfFile {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly mimeType: 'application/xml';
  readonly warnings: readonly string[];
  readonly toastMessage: string;
}

/** Serialized OSTIS 0.10 SCs text and export metadata from `encodeScsDocument`. */
export interface EncodedScsFile {
  readonly text: string;
  readonly fileName: string;
  readonly mimeType: 'text/plain;charset=utf-8';
  readonly warnings: readonly string[];
  readonly toastMessage: string;
}

/** Builds SCs read options matching the UI "Компактный / Подробный" import toggle. */
export function scsReadOptionsFor(compact: boolean): ScsReadOptions {
  return compact ? { foldMainIdtf: true } : { foldMainIdtf: false, hubBusThreshold: 0 };
}

/** Strips `.gwf` / `.scs` extension to produce a clean export stem. */
export function documentBaseName(docName: string): string {
  return docName.replace(/\.(gwf|scs)$/i, '') || 'knowledge_base';
}

/** Infers document format from filename extension (`.scs` vs legacy `.gwf`/`.xml`). */
export function detectDocumentFormat(fileName: string): DocumentFormat {
  return fileName.toLowerCase().endsWith('.scs') ? 'scs' : 'gwf';
}

/** Creates an empty untitled OSTIS 0.10 document session state. */
export function createEmptyDocumentResult(): LoadedDocumentResult {
  return {
    document: createDocument(),
    fileName: 'untitled.scs',
    encoding: 'utf-8',
    warnings: [],
    hasLayout: false,
    toastMessage: 'Создан новый документ',
  };
}

/** Decodes legacy GWF 1.6/2.0 bytes into an `ScgDocument` with status metadata. */
export function decodeGwfDocument(bytes: Uint8Array, fileName: string): LoadedDocumentResult {
  const { document, warnings } = readGwf(bytes);
  const encoding: ByteEncodingName = document.gwf?.encoding ?? 'utf-8';
  const toastMessage =
    warnings.length > 0 ? `Открыт ${fileName} (предупреждений: ${warnings.length})` : `Открыт ${fileName}`;
  return { document, fileName, encoding, warnings, hasLayout: false, toastMessage };
}

/**
 * Decodes SCs 0.10 text, restores `@ostis-studio-layout:v1` when present, and runs full or
 * incremental SCg auto-layout on unpinned elements.
 */
export function decodeScsDocument(text: string, fileName: string, compactScsImport: boolean): LoadedDocumentResult {
  const result = readScs(text, scsReadOptionsFor(compactScsImport));
  const restored = result.layoutRestoredIds;
  layoutScgDocument(result.document, restored && restored.size > 0 ? { pinnedIds: restored } : {});

  let toastMessage: string;
  if (result.hasLayout) {
    toastMessage =
      result.warnings.length > 0
        ? `Открыт ${fileName} (раскладка восстановлена · предупреждений: ${result.warnings.length})`
        : `Открыт ${fileName} (раскладка восстановлена)`;
  } else {
    toastMessage =
      result.warnings.length > 0
        ? `Импортирован ${fileName} (предупреждений: ${result.warnings.length})`
        : `Импортирован ${fileName} (${result.document.elements.size} эл.)`;
  }

  return {
    document: result.document,
    fileName,
    encoding: 'utf-8',
    warnings: result.warnings,
    hasLayout: result.hasLayout === true,
    toastMessage,
  };
}

/** Decodes raw file bytes by inspecting `fileName` extension (`.scs` vs `.gwf`). */
export function decodeDocumentBytes(
  bytes: Uint8Array,
  fileName: string,
  compactScsImport: boolean,
): LoadedDocumentResult {
  if (detectDocumentFormat(fileName) === 'scs') {
    return decodeScsDocument(UTF_8.decode(bytes), fileName, compactScsImport);
  }
  return decodeGwfDocument(bytes, fileName);
}

/** Decodes a built-in sample with its declared format and sample-oriented status text. */
export function decodeSampleDocument(
  format: DocumentFormat,
  bytes: Uint8Array,
  fileName: string,
  compactScsImport: boolean,
): LoadedDocumentResult {
  const loaded =
    format === 'scs'
      ? decodeScsDocument(UTF_8.decode(bytes), fileName, compactScsImport)
      : decodeGwfDocument(bytes, fileName);
  const verb = format === 'scs' ? 'Импортирован' : 'Открыт';
  const toastMessage =
    loaded.warnings.length > 0
      ? `${verb} ${fileName} (предупреждений: ${loaded.warnings.length})`
      : `${verb} ${fileName}`;
  return { ...loaded, toastMessage };
}

/** Encodes a document to legacy GWF bytes in the requested charset with downgrade warnings. */
export function encodeGwfDocument(doc: ScgDocument, docName: string, encoding: ByteEncodingName): EncodedGwfFile {
  const { bytes, warnings } = writeGwfWithWarnings(doc, { encoding });
  const fileName = `${documentBaseName(docName)}.gwf`;
  const toastMessage =
    warnings.length > 0
      ? `Сохранён ${fileName} (${encoding}) · предупреждений 0.10→GWF: ${warnings.length} (без потерь используйте .scs)`
      : `Сохранён ${fileName} (${encoding})`;
  return { bytes, fileName, mimeType: 'application/xml', warnings, toastMessage };
}

/** Encodes a document to canonical SCs 0.10 text (optionally embedding `@ostis-studio-layout:v1`). */
export function encodeScsDocument(
  doc: ScgDocument,
  docName: string,
  options: { readonly mapStandardKeynodes: boolean; readonly includeLayout: boolean },
): EncodedScsFile {
  const { text, warnings } = writeScs(doc, {
    mapStandardKeynodes: options.mapStandardKeynodes,
    includeLayout: options.includeLayout,
  });
  const fileName = `${documentBaseName(docName)}.scs`;
  return {
    text,
    fileName,
    mimeType: 'text/plain;charset=utf-8',
    warnings,
    toastMessage: `Экспортирован ${fileName}`,
  };
}
