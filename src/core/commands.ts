/**
 * Barrel exporting atomic editing commands, element factories, and cascade-delete builders
 * for `ScgDocument` on top of `CommandHistory`.
 */

// Element factories live in `document.ts`; they are re-exported here because every editing
// flow builds an element and immediately wraps it in an `AddElementCommand`.
export { buildBus, buildContour, buildNode, buildPair } from './document.ts';
export * from './commands/elementCommands.ts';
export * from './commands/layoutCommand.ts';
export * from './commands/semanticCommands.ts';
export * from './commands/deleteCommand.ts';
