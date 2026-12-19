/*
 * Keyboard shortcuts: undo/redo, delete, escape, tool hotkeys and the Space pan modifier.
 */

import type { GestureHost } from './gestureState.ts';
import type { KeySample } from './types.ts';
import { TOOL_HOTKEY } from './types.ts';

const TOOL_BY_DIGIT: Readonly<Record<string, keyof typeof TOOL_HOTKEY>> = Object.fromEntries(
  Object.entries(TOOL_HOTKEY).map(([tool, key]) => [key, tool]),
) as Readonly<Record<string, keyof typeof TOOL_HOTKEY>>;

/** Handles a key press; returns true when the editor consumed it (the app then preventDefault). */
export function handleKeyDown(host: GestureHost & SpaceState, sample: KeySample): boolean {
  if (sample.code === 'Space' || sample.key === ' ') {
    host.setSpacePressed(true);
    return true;
  }

  const mod = (sample.ctrlKey ?? false) || (sample.metaKey ?? false);
  const lower = sample.key.toLowerCase();

  if (mod && (lower === 'z' || sample.code === 'KeyZ')) {
    return sample.shiftKey ? host.redo() : host.undo();
  }
  if (mod && (lower === 'y' || sample.code === 'KeyY')) {
    return host.redo();
  }
  if (!mod && (sample.key === 'Delete' || sample.key === 'Backspace')) {
    return host.deleteSelection();
  }
  if (sample.key === 'Escape') {
    if (host.getGesture() !== null) {
      host.setGesture(null);
      host.notify();
      return true;
    }
    if (host.getSelectedIds().size > 0) {
      host.clearSelection();
      return true;
    }
    return false;
  }
  if (!mod && !sample.altKey && Object.hasOwn(TOOL_BY_DIGIT, sample.key)) {
    const tool = TOOL_BY_DIGIT[sample.key];
    if (tool !== undefined) {
      host.setTool(tool);
      return true;
    }
  }
  return false;
}

/** Releases transient modifier state (currently Space-bar panning) on key-up. */
export function handleKeyUp(host: SpaceState, sample: KeySample): void {
  if (sample.code === 'Space' || sample.key === ' ') {
    host.setSpacePressed(false);
  }
}

/** Space-bar pan modifier state, owned by the controller. */
export interface SpaceState {
  isSpacePressed(): boolean;
  setSpacePressed(pressed: boolean): void;
}

/** True when the pointer sample should pan instead of using the active tool. */
export function isPanTrigger(host: SpaceState, button: number): boolean {
  return button === 1 || button === 2 || (host.isSpacePressed() && button === 0);
}
