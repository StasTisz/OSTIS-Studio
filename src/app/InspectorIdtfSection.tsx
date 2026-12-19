/*
 * Shared identifier editing section for `InspectorPanel`: OSTIS 0.10 `system_idtf` validation
 * and multilingual `nrel_main_idtf` inputs (`lang_ru`, `lang_en`, and any additional languages).
 */

import { useCallback, useState } from 'react';
import { SetMainIdtfCommand, SetSystemIdtfCommand } from '../core/commands.ts';
import { isValidSystemIdtf, type ScgElement } from '../core/model.ts';
import { ScType } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import { isScsIdtfConst, isValidScsSystemIdtf, SCS_RESERVED_KEYNODES } from '../serialization/scs/mapping.ts';

function readOwnMainIdtf(mainIdtfs: Readonly<Record<string, string>>, lang: string): string {
  return Object.hasOwn(mainIdtfs, lang) ? (mainIdtfs[lang] ?? '') : '';
}

function isEditableLangKey(lang: string): boolean {
  return isValidSystemIdtf(lang) && lang !== '__proto__';
}

/** Validates `el.systemIdtf` against OSTIS 0.10 `ID_SYSTEM`, reserved keynodes, and constancy rules. */
export function validateSystemIdtfForElement(el: ScgElement): string | null {
  if (el.systemIdtf === '') return null;
  if (/[\u0400-\u04FF]/.test(el.systemIdtf)) {
    return 'Кириллица синтаксически запрещена в ID_SYSTEM (OSTIS 0.10 допускает только [a-zA-Z0-9_.]). Задайте английский system_idtf, а русское имя укажите в nrel_main_idtf (lang_ru) ниже.';
  }
  if (!isValidScsSystemIdtf(el.systemIdtf)) {
    return 'Допустимы только латинские буквы, цифры, «_» и точка (формат ID_SYSTEM)';
  }
  if (SCS_RESERVED_KEYNODES.has(el.systemIdtf)) {
    return 'Зарезервированный ключевой узел SCs';
  }
  if (el.kind === 'contour') {
    if (!isScsIdtfConst(el.systemIdtf)) return 'Контур константен — системный ID не должен начинаться с «_»';
  } else if (el.kind === 'node') {
    const t = ScType.from(el.scType);
    if (t.isVar() && isScsIdtfConst(el.systemIdtf)) {
      return 'У переменного узла системный ID должен начинаться с «_»';
    }
    if (t.isConst() && !isScsIdtfConst(el.systemIdtf)) {
      return 'У константного узла системный ID не должен начинаться с «_»';
    }
  } else if (el.kind === 'pair') {
    const t = ScType.from(el.scType);
    if (t.isVar() && isScsIdtfConst(el.systemIdtf)) {
      return 'У переменного коннектора системный ID должен начинаться с «_»';
    }
    if (t.isConst() && !isScsIdtfConst(el.systemIdtf)) {
      return 'У константного коннектора системный ID не должен начинаться с «_»';
    }
  }
  return null;
}

/** Props for `InspectorIdtfSection`. */
export interface InspectorIdtfSectionProps {
  readonly controller: EditorController;
  readonly element: ScgElement;
}

let nextIdtfFocusSession = 0;

/** Renders coalescing `system_idtf` and multilingual `nrel_main_idtf` inputs for any SCg element. */
export function InspectorIdtfSection({ controller, element }: InspectorIdtfSectionProps) {
  // Focus sessions: typing inside one session coalesces into a single undo step,
  // while switching elements and returning always allocates a fresh monotonic merge key.
  const [idtfSession, setIdtfSession] = useState(() => ++nextIdtfFocusSession);
  const [pinnedExtraLangs, setPinnedExtraLangs] = useState<readonly string[]>(() =>
    Object.keys(element.mainIdtfs)
      .filter((lang) => lang !== 'lang_ru' && lang !== 'lang_en' && (element.mainIdtfs[lang] ?? '') !== '')
      .sort((a, b) => a.localeCompare(b)),
  );
  const sysIdtfMergeKey = `sys-idtf-${idtfSession}`;
  const ruIdtfMergeKey = `main-ru-${idtfSession}`;
  const enIdtfMergeKey = `main-en-${idtfSession}`;

  const bumpFocusSession = useCallback(() => {
    setIdtfSession(++nextIdtfFocusSession);
  }, []);

  const pinExtraLang = useCallback((lang: string) => {
    setPinnedExtraLangs((prev) => (prev.includes(lang) ? prev : [...prev, lang].sort((a, b) => a.localeCompare(b))));
  }, []);

  const setSystemIdtf = useCallback(
    (id: string, value: string) => controller.executeCommand(new SetSystemIdtfCommand(id, value, sysIdtfMergeKey)),
    [controller, sysIdtfMergeKey],
  );

  const setMainIdtf = useCallback(
    (id: string, lang: string, value: string, mergeKey: string) => {
      if (!isEditableLangKey(lang)) return;
      controller.executeCommand(new SetMainIdtfCommand(id, lang, value, mergeKey));
    },
    [controller],
  );

  const systemIdtfError = validateSystemIdtfForElement(element);
  const extraLangSet = new Set(pinnedExtraLangs);
  for (const lang of Object.keys(element.mainIdtfs)) {
    if (lang !== 'lang_ru' && lang !== 'lang_en' && (element.mainIdtfs[lang] ?? '') !== '') {
      extraLangSet.add(lang);
    }
  }
  const extraLangs = [...extraLangSet].sort((a, b) => a.localeCompare(b));

  const showLegacyIdtfHint =
    element.systemIdtf === '' &&
    (element.kind === 'node' || element.kind === 'contour') &&
    Object.values(element.mainIdtfs).some((v) => v.length > 0);

  return (
    <>
      <label className="field">
        <span className="field-head">
          <span>Системный идентификатор</span>
          <code className="field-code">system_idtf</code>
        </span>
        <input
          type="text"
          value={element.systemIdtf}
          placeholder="Например: concept_threat"
          onFocus={bumpFocusSession}
          onChange={(e) => setSystemIdtf(element.id, e.target.value)}
        />
        {systemIdtfError !== null && <span className="field-error">{systemIdtfError}</span>}
      </label>

      {showLegacyIdtfHint && (
        <div className="info-banner muted-banner">
          Не задан системный ID (system_idtf): при экспорте в SCs создастся локальный узел ..node_N и дополнительная
          связка nrel_main_idtf. В OSTIS 0.10 рекомендуется задавать латинский system_idtf (русское имя без системного
          ID — наследие KBE).
        </div>
      )}

      <label className="field">
        <span className="field-head">
          <span>Основной идентификатор (рус.)</span>
          <code className="field-code">lang_ru</code>
        </span>
        <input
          type="text"
          value={readOwnMainIdtf(element.mainIdtfs, 'lang_ru')}
          placeholder="Например: Угроза"
          onFocus={bumpFocusSession}
          onChange={(e) => setMainIdtf(element.id, 'lang_ru', e.target.value, ruIdtfMergeKey)}
        />
      </label>

      <label className="field">
        <span className="field-head">
          <span>Основной идентификатор (англ.)</span>
          <code className="field-code">lang_en</code>
        </span>
        <input
          type="text"
          value={readOwnMainIdtf(element.mainIdtfs, 'lang_en')}
          placeholder="Например: Threat"
          onFocus={bumpFocusSession}
          onChange={(e) => setMainIdtf(element.id, 'lang_en', e.target.value, enIdtfMergeKey)}
        />
      </label>

      {extraLangs.map((lang) => {
        const validLang = isEditableLangKey(lang);
        return (
          <label key={lang} className="field">
            <span className="field-head">
              <span>Дополнительный язык</span>
              <code className="field-code">{lang}</code>
            </span>
            <input
              type="text"
              value={readOwnMainIdtf(element.mainIdtfs, lang)}
              readOnly={!validLang}
              onFocus={() => {
                pinExtraLang(lang);
                bumpFocusSession();
              }}
              onChange={(e) => {
                if (!validLang) return;
                pinExtraLang(lang);
                setMainIdtf(element.id, lang, e.target.value, `main-${lang}-${idtfSession}`);
              }}
            />
            {!validLang && (
              <span className="field-error">
                Некорректный идентификатор языка «{lang}» — редактирование заблокировано
              </span>
            )}
          </label>
        );
      })}
    </>
  );
}
