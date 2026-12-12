/* Positioned error thrown by the SCs lexer and parser (1-based line and column). */

/** Positioned syntax error thrown by the SCs lexer and LL(2) parser with 1-based line and column. */
export class ScsParseError extends Error {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(`SCs syntax error at ${line}:${column}: ${message}`);
    this.name = 'ScsParseError';
    this.line = line;
    this.column = column;
  }
}
