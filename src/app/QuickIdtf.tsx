/*
 * In-place identifier popover: rename a node or contour right beside it. Classifies
 * legacy/quick input into `systemIdtf` vs `mainIdtfs` (`lang_ru`/`lang_en`) and displays a
 * live target indicator; Escape cancels.
 */

import { useEffect, useRef } from 'react';
import { SetMainIdtfCommand, SetSystemIdtfCommand } from '../core/commands.ts';
import { CompositeCommand, type ScgCommand } from '../core/history.ts';
import { classifyLegacyIdtf, getDisplayIdtf, isValidSystemIdtf, type ScgElement } from '../core/model.ts';
import { ScType } from '../core/types.ts';
import type { EditorController } from '../input/controller.ts';
import { isScsIdtfConst, SCS_RESERVED_KEYNODES } from '../serialization/scs/mapping.ts';

/** Anchored state of the inline quick-identifier popover opened on element tap. */
export interface QuickIdtfState {
  readonly elementId: string;
  readonly x: number;
  readonly y: number;
  readonly value: string;
}

interface QuickIdtfProps {
  readonly controller: EditorController;
  readonly state: QuickIdtfState;
  readonly onValueChange: (value: string) => void;
  readonly onClose: () => void;
}

function isEditableLangKey(lang: string): boolean {
  return isValidSystemIdtf(lang) && lang !== '__proto__';
}

function displayedLangKey(el: Pick<ScgElement, 'mainIdtfs'>): string | undefined {
  for (const fallback of ['lang_ru', 'lang_en']) {
    const val = Object.hasOwn(el.mainIdtfs, fallback) ? el.mainIdtfs[fallback] : undefined;
    if (val !== undefined && val.length > 0) return fallback;
  }
  const others = Object.keys(el.mainIdtfs)
    .filter((k) => k !== 'lang_ru' && k !== 'lang_en')
    .sort((a, b) => a.localeCompare(b));
  for (const lang of others) {
    const val = el.mainIdtfs[lang];
    if (val !== undefined && val.length > 0) return lang;
  }
  return undefined;
}

function describeQuickClassification(
  value: string,
  el: ScgElement | undefined,
): { readonly label: string; readonly warn: boolean } {
  const trimmed = value.trim();
  if (trimmed === '') return { label: 'Очистить отображаемое имя', warn: false };
  const classified = classifyLegacyIdtf(trimmed);
  if (classified.systemIdtf !== '') {
    if (SCS_RESERVED_KEYNODES.has(classified.systemIdtf)) {
      return { label: 'Зарезервированный ключевой узел SCs', warn: true };
    }
    if (el !== undefined) {
      const idConst = isScsIdtfConst(classified.systemIdtf);
      if (el.kind === 'contour' && !idConst) {
        return { label: 'system_idtf: уберите префикс «_» для контура', warn: true };
      }
      if (el.kind === 'node' || el.kind === 'pair') {
        const t = ScType.from(el.scType);
        if (t.isVar() && idConst) return { label: 'system_idtf: нужен префикс «_» (var)', warn: true };
        if (t.isConst() && !idConst) return { label: 'system_idtf: уберите «_» (const)', warn: true };
      }
      if (displayedLangKey(el) !== undefined) {
        return { label: '→ системный ID (system_idtf) · на холсте отображается nrel_main_idtf', warn: false };
      }
    }
    return { label: '→ системный ID (system_idtf)', warn: false };
  }
  if (classified.mainIdtfs['lang_ru'] !== undefined) {
    if (el !== undefined && el.systemIdtf === '') {
      return { label: '→ nrel_main_idtf (lang_ru) · без латинского system_idtf в SCs создастся ..node_N', warn: false };
    }
    return { label: '→ основной idtf (lang_ru)', warn: false };
  }
  return { label: '→ основной idtf (lang_en)', warn: false };
}

/** Floating inline identifier editor that classifies input into `system_idtf` or `nrel_main_idtf`. */
export function QuickIdtf({ controller, state, onValueChange, onClose }: QuickIdtfProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
  }, [state.elementId]);

  const current = controller.getDocument().elements.get(state.elementId);
  const preview = describeQuickClassification(state.value, current);
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const maxTop = Math.max(12, viewportHeight - 96);

  return (
    <form
      className="quick-idtf-wrap"
      style={{
        left: `${Math.min(Math.max(52, state.x - 135), Math.max(52, window.innerWidth - 296))}px`,
        top: `${Math.min(Math.max(12, state.y + 18), maxTop)}px`,
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = state.value.trim();
        if (current !== undefined) {
          const activeLang = displayedLangKey(current);
          const cmds: ScgCommand[] = [];
          if (trimmed === '') {
            if (activeLang !== undefined) {
              if (isEditableLangKey(activeLang)) {
                cmds.push(new SetMainIdtfCommand(current.id, activeLang, ''));
              }
            } else if (current.systemIdtf !== '') {
              cmds.push(new SetSystemIdtfCommand(current.id, ''));
            }
          } else if (trimmed !== getDisplayIdtf(current)) {
            const classified = classifyLegacyIdtf(trimmed);
            if (classified.systemIdtf !== '') {
              if (SCS_RESERVED_KEYNODES.has(classified.systemIdtf)) {
                return;
              }
              if (current.systemIdtf !== classified.systemIdtf) {
                cmds.push(new SetSystemIdtfCommand(current.id, classified.systemIdtf));
              }
            } else {
              const entry = Object.entries(classified.mainIdtfs)[0];
              if (entry !== undefined) {
                const [targetLang, targetText] = entry;
                if (activeLang !== undefined && activeLang !== targetLang && isEditableLangKey(activeLang)) {
                  cmds.push(new SetMainIdtfCommand(current.id, activeLang, ''));
                }
                if (isEditableLangKey(targetLang)) {
                  cmds.push(new SetMainIdtfCommand(current.id, targetLang, targetText));
                }
              }
            }
          }
          if (cmds.length === 1) controller.executeCommand(cmds[0]!);
          else if (cmds.length > 1) controller.executeCommand(new CompositeCommand('Переименовать элемент', cmds));
        }
        onClose();
      }}
    >
      <div className="quick-idtf-row">
        <input
          ref={inputRef}
          type="text"
          value={state.value}
          placeholder="Имя или system_idtf..."
          onChange={(e) => onValueChange(e.target.value)}
        />
        <button type="submit" className="quick-ok" title="Сохранить" aria-label="Сохранить">
          ✓
        </button>
      </div>
      <div className={`quick-idtf-hint ${preview.warn ? 'warn' : ''}`}>{preview.label}</div>
    </form>
  );
}
