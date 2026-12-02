/*
 * DOM-free input event samples and configuration for the unified pointer controller.
 * Keeps `src/input/` independent of browser globals (`PointerEvent`, `WheelEvent`, etc.).
 */

import type { Point } from '../core/model.ts';
import type { PointerKind } from '../core/pointer.ts';
import type { NodeTypeAlias, PairTypeAlias } from '../core/types.ts';
import type { Viewport } from '../rendering/viewport.ts';

export type EditorTool = 'select' | 'node' | 'pair' | 'bus' | 'contour' | 'eraser';

/** Every tool in the dock, in dock order. */
export const EDITOR_TOOLS: readonly EditorTool[] = ['select', 'node', 'pair', 'bus', 'contour', 'eraser'];

/** The single source of tool hotkeys: the dock labels and the key handler derive from it. */
export const TOOL_HOTKEY: Readonly<Record<EditorTool, string>> = {
  select: '1',
  node: '2',
  pair: '3',
  bus: '4',
  contour: '5',
  eraser: '6',
};

/** Alias of `PointerKind` from core, kept for callers that import it from here. */
export type InputPointerKind = PointerKind;

export type TouchMode = 'pan' | 'draw';

export interface PointerSample {
  readonly pointerId: number;
  readonly pointerType: InputPointerKind;
  readonly x: number;
  readonly y: number;
  readonly button: number;
  readonly buttons: number;
  readonly pressure?: number;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly timeStamp: number;
  /** High-frequency intermediate points in CSS screen coordinates (`getCoalescedEvents`). */
  readonly coalesced?: readonly Point[];
}

export interface WheelSample {
  readonly x: number;
  readonly y: number;
  readonly deltaY: number;
  readonly ctrlKey?: boolean;
}

export interface KeySample {
  readonly key: string;
  readonly code?: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

export interface EditorControllerOptions {
  readonly viewport?: Viewport;
  readonly surfaceWidth?: number;
  readonly surfaceHeight?: number;
  readonly tool?: EditorTool;
  readonly touchMode?: TouchMode;
  readonly activeNodeType?: NodeTypeAlias;
  readonly activePairType?: PairTypeAlias;
  readonly autoCreateNodesForPair?: boolean;
  readonly multiTouchUndo?: boolean;
}
