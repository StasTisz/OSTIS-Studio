/*
 * Pure UI formatting, delta summary, template preset, error diagnostics, and incremental-layout
 * helpers for Stage 2 (`sc-server`) integration in `src/app/`.
 */

import { createDocument } from '../core/document.ts';
import type {
  ScAddr,
  ScConnectionStatus,
  ScMemoryDelta,
  SemanticDocumentProjection,
  SemanticElementProjection,
} from '../core/ostisBoundary.ts';
import { ScType } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import type { ActionRunStatus, PullResult } from '../ostis/index.ts';
import { isValidScAddr, isValidWireSystemIdtf, ScServerError } from '../ostis/index.ts';
import { computeIncrementalLayout, computeScgLayout } from '../rendering/layout/index.ts';
import { detectMixedContentWarning } from './browserWebSocket.ts';

/** Compact counts of unsynchronized local semantic changes against `lastSyncedProjection`. */
export interface PendingDeltaSummary {
  readonly created: number;
  readonly updated: number;
  readonly deleted: number;
  readonly total: number;
}

/** Zero-change pending summary singleton. */
export const EMPTY_DELTA_SUMMARY: PendingDeltaSummary = {
  created: 0,
  updated: 0,
  deleted: 0,
  total: 0,
};

/** Summarizes a `ScMemoryDelta` into compact `+N ~M -K` counts. */
export function summarizeSemanticDelta(delta: ScMemoryDelta): PendingDeltaSummary {
  const created = delta.created.length;
  const updated = delta.updated.length;
  const deleted = delta.deletedIds.length;
  return { created, updated, deleted, total: created + updated + deleted };
}

/** Formats non-zero pending semantic changes as `+N ~M -K` (empty string when synced). */
export function formatDeltaBadge(summary: PendingDeltaSummary): string {
  const parts: string[] = [];
  if (summary.created > 0) parts.push(`+${summary.created}`);
  if (summary.updated > 0) parts.push(`~${summary.updated}`);
  if (summary.deleted > 0) parts.push(`-${summary.deleted}`);
  return parts.join(' ');
}

/** Plain-Russian connection status label suitable for non-OSTIS users. */
export function formatConnectionStatusLabel(status: ScConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'Подключён';
    case 'connecting':
      return 'Подключение…';
    case 'reconnecting':
      return 'Переподключение…';
    case 'error':
      return 'Ошибка связи';
    case 'disconnected':
      return 'Оффлайн';
  }
}

/** Compact badge metadata for an `ActionRunner` completion status. */
export function formatActionStatusMeta(status: ActionRunStatus): {
  readonly label: string;
  readonly tone: 'success' | 'warn' | 'danger' | 'muted';
} {
  switch (status) {
    case 'successfully':
      return { label: 'Выполнено успешно', tone: 'success' };
    case 'unsuccessfully':
      return { label: 'Завершено без результата', tone: 'warn' };
    case 'with_error':
      return { label: 'Завершено с ошибкой', tone: 'danger' };
    case 'unknown':
      return { label: 'Завершено (статус не задан)', tone: 'muted' };
  }
}

/** Human-readable Russian element type chip for search hits and action classes. */
export function formatHitTypeBadge(scTypeBits: number): string {
  const t = ScType.from(scTypeBits);
  if (t.isStructure()) return 'Структура';
  if (t.isLink()) return 'Ссылка';
  if (t.isClass()) return 'Класс';
  if (t.isNonRole()) return 'Отношение';
  if (t.isRole()) return 'Роль';
  if (t.isTuple()) return 'Кортеж';
  if (t.isConnector()) return 'Связь';
  if (t.isNode()) return 'Узел';
  return 'Элемент';
}

/** Picks the most readable label (`lang_ru` → `lang_en` → any `mainIdtf` → `systemIdtf` → `@addr`). */
export function getHitDisplayLabel(hit: {
  readonly addr: ScAddr;
  readonly systemIdtf: string;
  readonly mainIdtfs: Readonly<Record<string, string>>;
}): string {
  const ru = hit.mainIdtfs['lang_ru']?.trim();
  if (ru) return ru;
  const en = hit.mainIdtfs['lang_en']?.trim();
  if (en) return en;
  for (const val of Object.values(hit.mainIdtfs)) {
    const trimmed = val.trim();
    if (trimmed) return trimmed;
  }
  if (hit.systemIdtf.trim()) return hit.systemIdtf.trim();
  return `@${hit.addr}`;
}

/** Structured diagnostic message shown in the connection / action UI when an error occurs. */
export interface OstisErrorHint {
  readonly title: string;
  readonly details: string;
  readonly tip?: string;
}

function getScServerErrorCode(error: unknown): string | null {
  if (error instanceof ScServerError) return error.code;
  if (error instanceof Error && error.name === 'ScServerError' && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/** Translates low-level transport/RPC errors into understandable Russian diagnostics with recovery hints. */
export function formatOstisErrorHint(error: unknown, endpointUrl: string, pageProtocol?: string): OstisErrorHint {
  const mixedContentTip = detectMixedContentWarning(endpointUrl, pageProtocol);
  const details = error instanceof Error ? error.message : String(error);
  const scCode = getScServerErrorCode(error);

  if (scCode !== null) {
    if (scCode === 'TRANSPORT_CLOSED' || scCode === 'HANDSHAKE_FAILED') {
      return {
        title: 'Не удалось подключиться к sc-server',
        details,
        tip:
          mixedContentTip ??
          'Проверьте, что контейнер sc-machine запущен на порту 8090 (`docker compose -f docker/docker-compose.ostis.yml up -d`).',
      };
    }
    if (scCode === 'TRANSPORT_TIMEOUT') {
      return {
        title: 'Сервер не ответил вовремя',
        details,
        tip: 'Попробуйте уменьшить объём запроса или увеличить таймаут, если агент выполняет тяжёлый поиск.',
      };
    }
    if (scCode === 'VALIDATION_ERROR') {
      return {
        title: 'Проверьте введённые параметры',
        details,
      };
    }
    return {
      title: 'Сервер вернул ошибку',
      details,
    };
  }

  return {
    title: 'Ошибка операции',
    details,
    ...(mixedContentTip !== null ? { tip: mixedContentTip } : {}),
  };
}

/** Ready-to-use `ScTemplate` search preset shown in the Knowledge Base Explorer. */
export interface ScTemplatePreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  buildScs(workspaceIdtf: string, selectedSystemIdtf?: string): string;
}

/** Beginner-friendly SCs template presets requiring no prior knowledge of SCs syntax. */
export const TEMPLATE_PRESETS: readonly ScTemplatePreset[] = [
  {
    id: 'workspace_members',
    label: 'Элементы области',
    description: 'Показать всё содержимое текущей рабочей области',
    buildScs: (ws) => `${ws || 'ostis_studio_workspace'} _-> _el;;`,
  },
  {
    id: 'subclasses',
    label: 'Подклассы понятия',
    description: 'Найти вложенные классы через отношение включения (nrel_inclusion)',
    buildScs: (ws, sel) => `${sel || ws || 'action'} _=> nrel_inclusion:: _subclass;;`,
  },
  {
    id: 'incoming_links',
    label: 'Входящие связи',
    description: 'Найти классы и структуры, содержащие выбранный или корневой узел',
    buildScs: (ws, sel) => `_class _-> ${sel || ws || 'ostis_studio_workspace'};;`,
  },
];

/** Outcome returned after applying a pulled graph or incoming remote delta onto `EditorController`. */
export interface AppliedCanvasDeltaSummary {
  readonly createdCount: number;
  readonly updatedCount: number;
  readonly deletedCount: number;
  readonly deletedIds: readonly string[];
  readonly historyReset: boolean;
}

/**
 * Applies an incoming `ScMemoryDelta` onto `controller` without polluting local Undo,
 * preserving every previously drawn element's coordinates via `computeIncrementalLayout`.
 */
export function applyExternalDeltaWithLayout(
  controller: EditorController,
  delta: ScMemoryDelta,
  fitWhenPreviouslyEmpty = true,
): AppliedCanvasDeltaSummary {
  const doc = controller.getDocument();
  const pinnedIds = new Set<string>(doc.elements.keys());
  const wasEmpty = pinnedIds.size === 0;
  const result = controller.applyExternalDelta(delta, { recordInHistory: false });
  if (result.createdIds.length > 0) {
    if (wasEmpty) {
      controller.applyExternalLayout(computeScgLayout(controller.getDocument()));
      if (fitWhenPreviouslyEmpty) controller.fitToDocument();
    } else {
      controller.applyExternalLayout(computeIncrementalLayout(controller.getDocument(), pinnedIds));
    }
  }
  return {
    createdCount: result.createdIds.length,
    updatedCount: result.updatedIds.length,
    deletedCount: result.deletedIds.length,
    deletedIds: result.deletedIds,
    historyReset: result.historyReset,
  };
}

/**
 * Loads a `PullResult` onto the canvas either by merging incrementally (without shifting existing nodes)
 * or by replacing the document with a freshly laid-out graph.
 */
export function applyPulledResultToController(
  controller: EditorController,
  pullResult: PullResult,
  mode: 'merge' | 'replace',
): AppliedCanvasDeltaSummary {
  if (mode === 'replace') {
    const freshDoc = createDocument();
    controller.loadDocument(freshDoc, false);
    const applied = controller.applyExternalDelta(pullResult.delta, { recordInHistory: false });
    if (controller.getDocument().elements.size > 0) {
      controller.applyExternalLayout(computeScgLayout(controller.getDocument()));
      controller.fitToDocument();
    }
    return {
      createdCount: applied.createdIds.length,
      updatedCount: applied.updatedIds.length,
      deletedCount: applied.deletedIds.length,
      deletedIds: applied.deletedIds,
      historyReset: false,
    };
  }
  return applyExternalDeltaWithLayout(controller, pullResult.delta, true);
}

/** Safely reads a trimmed non-empty string from `window.localStorage` (falling back in private/headless mode). */
export function readStoredString(key: string, fallback: string): string {
  try {
    const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
    const val = storage !== undefined ? storage.getItem(key) : null;
    return val !== null && val.trim().length > 0 ? val.trim() : fallback;
  } catch {
    return fallback;
  }
}

/** Safely writes a string to `window.localStorage`, ignoring quota/security errors. */
export function writeStoredString(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') window.localStorage?.setItem(key, value);
  } catch {
    // Ignore private-mode / quota errors.
  }
}

/** Counts how many elements in the active `EditorController` document have a live bound `scAddr`. */
export function countBoundElements(controller: EditorController): number {
  let count = 0;
  for (const el of controller.getDocument().elements.values()) {
    if (el.scAddr !== undefined && el.scAddr > 0) count++;
  }
  return count;
}

/** Creates an empty `SemanticDocumentProjection` baseline. */
export function createEmptyProjection(): SemanticDocumentProjection {
  return { elements: new Map(), canonicalIdByElementId: new Map(), busOwnerByBusId: new Map() };
}

/** Builds a baseline projection containing ONLY elements already bound to a positive `ScAddr`. */
export function extractBoundProjection(projection: SemanticDocumentProjection): SemanticDocumentProjection {
  const elements = new Map<string, SemanticElementProjection>();
  const canonicalIdByElementId = new Map<string, string>();
  for (const [id, el] of projection.elements) {
    if (el.scAddr !== undefined && el.scAddr > 0) {
      elements.set(id, el);
      canonicalIdByElementId.set(id, id);
    }
  }
  return { elements, canonicalIdByElementId, busOwnerByBusId: new Map() };
}

/** Returns a copy of `projection` with `assignedAddrs` applied without absorbing post-snapshot local edits. */
export function applyAssignedAddrsToProjection(
  projection: SemanticDocumentProjection,
  assignedAddrs: ReadonlyMap<string, ScAddr>,
): SemanticDocumentProjection {
  const elements = new Map<string, SemanticElementProjection>();
  const canonicalIdByElementId = new Map<string, string>();
  for (const [id, el] of projection.elements) {
    const assigned = assignedAddrs.get(id);
    elements.set(id, assigned !== undefined && assigned > 0 ? { ...el, scAddr: assigned } : el);
    canonicalIdByElementId.set(id, id);
  }
  return { elements, canonicalIdByElementId, busOwnerByBusId: new Map() };
}

/**
 * Merges an applied remote/pulled `ScMemoryDelta` into `base` without discarding unrelated local edits
 * and without inserting phantom `sc_<addr>` IDs when `actualCurrentProj` matched by `scAddr`.
 */
export function mergeDeltaIntoProjection(
  base: SemanticDocumentProjection,
  delta: ScMemoryDelta,
  actualCurrentProj?: SemanticDocumentProjection,
  appliedDeletedIds?: readonly string[],
): SemanticDocumentProjection {
  const nextElements = new Map(base.elements);
  for (const id of delta.deletedIds) nextElements.delete(id);
  if (appliedDeletedIds !== undefined) {
    for (const id of appliedDeletedIds) nextElements.delete(id);
  }

  const actualIdByAddr = new Map<ScAddr, string>();
  if (actualCurrentProj !== undefined) {
    for (const [id, el] of actualCurrentProj.elements) {
      if (el.scAddr !== undefined && el.scAddr > 0) actualIdByAddr.set(el.scAddr, id);
    }
  }

  const removeStaleAliasForAddr = (addr: ScAddr | undefined, keepId: string): void => {
    if (addr === undefined || addr <= 0) return;
    for (const [existingId, existingEl] of nextElements) {
      if (existingId !== keepId && existingEl.scAddr === addr) nextElements.delete(existingId);
    }
  };

  for (const el of [...delta.created, ...delta.updated]) {
    if (actualCurrentProj === undefined) {
      removeStaleAliasForAddr(el.scAddr, el.id);
      nextElements.set(el.id, el);
      continue;
    }
    const resolvedId = actualCurrentProj.elements.has(el.id)
      ? el.id
      : el.scAddr !== undefined && el.scAddr > 0
        ? actualIdByAddr.get(el.scAddr)
        : undefined;
    if (resolvedId === undefined) continue;
    const actualEl = actualCurrentProj.elements.get(resolvedId);
    if (actualEl === undefined) continue;
    removeStaleAliasForAddr(actualEl.scAddr ?? el.scAddr, resolvedId);
    nextElements.set(resolvedId, actualEl);
  }

  const canonicalIdByElementId = new Map<string, string>();
  for (const id of nextElements.keys()) canonicalIdByElementId.set(id, id);
  return { elements: nextElements, canonicalIdByElementId, busOwnerByBusId: new Map() };
}

/** Strict parser for an `ActionRunner` class or `rrel_N` input (`@uint32`, `uint32`, or ASCII `system_idtf`). */
export function parseActionTargetInput(
  raw: string,
  fieldLabel: string,
): { readonly ok: true; readonly value: ScAddr | string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: `Укажите ${fieldLabel}` };
  }
  if (trimmed.startsWith('@')) {
    const body = trimmed.slice(1);
    if (!/^\d+$/.test(body)) {
      return { ok: false, error: `${fieldLabel}: некорректный адрес «${trimmed}» (ожидается @число)` };
    }
    const num = Number(body);
    if (!isValidScAddr(num, false)) {
      return { ok: false, error: `${fieldLabel}: адрес @scAddr должен быть в диапазоне 1..4294967295` };
    }
    return { ok: true, value: num };
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!isValidScAddr(num, false)) {
      return { ok: false, error: `${fieldLabel}: адрес scAddr должен быть в диапазоне 1..4294967295` };
    }
    return { ok: true, value: num };
  }
  if (!isValidWireSystemIdtf(trimmed)) {
    return {
      ok: false,
      error: `${fieldLabel}: укажите латинский system_idtf (a-z, 0-9, _) или @scAddr`,
    };
  }
  return { ok: true, value: trimmed };
}

/** Validates ordered `rrel_1..N` drafts, rejecting leading/middle gaps instead of silently shifting roles. */
export function parseActionArgsDraft(
  drafts: readonly { readonly raw: string }[],
): { readonly ok: true; readonly args: (ScAddr | string)[] } | { readonly ok: false; readonly error: string } {
  let lastNonEmpty = -1;
  for (let i = drafts.length - 1; i >= 0; i--) {
    if (drafts[i]!.raw.trim().length > 0) {
      lastNonEmpty = i;
      break;
    }
  }
  const parsedArgs: (ScAddr | string)[] = [];
  for (let i = 0; i <= lastNonEmpty; i++) {
    const raw = drafts[i]!.raw;
    if (raw.trim().length === 0) {
      return {
        ok: false,
        error: `Заполните аргумент rrel_${i + 1} перед rrel_${lastNonEmpty + 1} (пустые слоты нельзя пропускать)`,
      };
    }
    const parsed = parseActionTargetInput(raw, `аргумент rrel_${i + 1}`);
    if (!parsed.ok) return parsed;
    parsedArgs.push(parsed.value);
  }
  return { ok: true, args: parsedArgs };
}
