/*
 * Atomic editing commands and cascade-delete builder for `ScgDocument`, built on top
 * of `ScgCommand` / `CompositeCommand` / `cloneElement` in `history.ts`.
 */

// Element factories live in `document.ts`; they are re-exported here because every editing
// flow builds an element and immediately wraps it in an `AddElementCommand`.
export { buildBus, buildContour, buildNode, buildPair } from './document.ts';
export * from './commands/elementCommands.ts';
export * from './commands/semanticCommands.ts';
export * from './commands/deleteCommand.ts';
