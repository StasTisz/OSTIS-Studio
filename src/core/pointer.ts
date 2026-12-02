/*
 * Platform-independent classification of an input device channel. Mirrors the `pointerType`
 * values of the `Pointer Events API`, so `src/rendering/` (hit tolerances) and `src/input/`
 * (gesture rules) can share it without depending on each other.
 */

export type PointerKind = 'pen' | 'touch' | 'mouse';

export const POINTER_KINDS: readonly PointerKind[] = ['pen', 'touch', 'mouse'];
