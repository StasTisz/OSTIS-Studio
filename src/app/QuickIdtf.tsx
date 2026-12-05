/*
 * In-place identifier popover: rename a node or contour right beside it. Classifies
 * legacy/quick input into `systemIdtf` vs `mainIdtfs` (`lang_ru`/`lang_en`); Escape cancels.
 */

import { useEffect, useRef } from 'react';
import { SetMainIdtfCommand, SetSystemIdtfCommand } from '../core/commands.ts';
import { CompositeCommand, type ScgCommand } from '../core/history.ts';
import { classifyLegacyIdtf, getDisplayIdtf, type ScgElement } from '../core/model.ts';
import type { EditorController } from '../input/controller.ts';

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

export function QuickIdtf({ controller, state, onValueChange, onClose }: QuickIdtfProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
  }, [state.elementId]);

  return (
    <form
      className="quick-idtf"
      style={{
        left: `${Math.min(Math.max(52, state.x - 135), Math.max(52, window.innerWidth - 296))}px`,
        top: `${Math.min(Math.max(12, state.y + 18), Math.max(24, (window.innerHeight - 40) * 0.44))}px`,
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const current = controller.getDocument().elements.get(state.elementId);
        if (current !== undefined && getDisplayIdtf(current) !== state.value) {
          const activeLang = displayedLangKey(current);
          const cmds: ScgCommand[] = [];
          if (state.value === '') {
            cmds.push(
              activeLang !== undefined
                ? new SetMainIdtfCommand(current.id, activeLang, '')
                : new SetSystemIdtfCommand(current.id, ''),
            );
          } else {
            const classified = classifyLegacyIdtf(state.value);
            if (classified.systemIdtf !== '') {
              if (activeLang !== undefined) cmds.push(new SetMainIdtfCommand(current.id, activeLang, ''));
              cmds.push(new SetSystemIdtfCommand(current.id, classified.systemIdtf));
            } else {
              const entry = Object.entries(classified.mainIdtfs)[0];
              if (entry !== undefined) {
                const [targetLang, targetText] = entry;
                if (activeLang !== undefined && activeLang !== targetLang) {
                  cmds.push(new SetMainIdtfCommand(current.id, activeLang, ''));
                }
                cmds.push(new SetMainIdtfCommand(current.id, targetLang, targetText));
              }
            }
          }
          if (cmds.length === 1) controller.executeCommand(cmds[0]!);
          else if (cmds.length > 1) controller.executeCommand(new CompositeCommand('Rename element', cmds));
        }
        onClose();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        value={state.value}
        placeholder="IDTF..."
        onChange={(e) => onValueChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <button type="submit" className="quick-ok" title="Сохранить" aria-label="Сохранить">
        ✓
      </button>
    </form>
  );
}
