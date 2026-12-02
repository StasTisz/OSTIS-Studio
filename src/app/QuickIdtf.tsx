/*
 * In-place identifier popover: rename a node or contour right beside it. Submits a single
 * `SetIdtfCommand`; Escape cancels without touching history.
 */

import { useEffect, useRef } from 'react';
import { SetIdtfCommand } from '../core/commands.ts';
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
        if (current !== undefined && current.idtf !== state.value) {
          controller.executeCommand(new SetIdtfCommand(state.elementId, state.value));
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
