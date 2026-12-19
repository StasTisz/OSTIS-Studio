/*
 * SCs 0.10 lexer (`standards/scs-grammar/scs.g4`): whitespace, line and block comments,
 * contour and internal delimiters, sc-link content (`[...]`, `_[...]`, `![...]!`), URL literals
 * (`"..."`), sentence terminators, attribute colons, connectors (maximal munch over every
 * grammar connector), single-character punctuation, `@alias` and `ID_SYSTEM` names.
 * Pure ES2023 without DOM/Node dependencies.
 */

import { ScsParseError } from './error.ts';
import { SCS_ALL_CONNECTORS_BY_LENGTH, unescapeScsContent } from './mapping.ts';

/** Discriminator of lexical tokens produced by `tokenizeScs` according to `scs.g4`. */
export type TokenKind =
  | 'CONTOUR_BEGIN'
  | 'CONTOUR_END'
  | 'INTERNAL_BEGIN'
  | 'INTERNAL_END'
  | 'CONTENT'
  | 'LINK'
  | 'DOUBLE_SEMI'
  | 'SEMI'
  | 'ATTR'
  | 'CONNECTOR'
  | 'EQ'
  | 'PIPE'
  | 'HASH'
  | 'LPAREN'
  | 'RPAREN'
  | 'LBRACE'
  | 'RBRACE'
  | 'LT'
  | 'GT'
  | 'ALIAS'
  | 'ID_SYSTEM'
  | 'EOF';

/** Positioned SCs lexical token with 1-based line and column coordinates. */
export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  /** `CONTENT`: a variable link (`_[...]`); `ATTR`: the `::` (variable) form. */
  readonly isVar?: boolean;
  readonly line: number;
  readonly column: number;
}

const ID_SYSTEM_CHAR = /[a-zA-Z0-9_.]/;
const ALIAS_CHAR = /[a-zA-Z0-9_]/;
const ESCAPABLE_CONTENT = new Set(['[', ']', '\\', '*']);
const WHITESPACE = new Set([' ', '\t', '\r', '\n', '\u2028', '\u2029']);
const SINGLE_CHAR_TOKENS: Readonly<Record<string, TokenKind>> = {
  '=': 'EQ',
  '|': 'PIPE',
  '#': 'HASH',
  '(': 'LPAREN',
  ')': 'RPAREN',
  '{': 'LBRACE',
  '}': 'RBRACE',
  '<': 'LT',
  '>': 'GT',
};

const TWO_CHAR_DELIMITERS: ReadonlyArray<readonly [string, TokenKind]> = [
  ['[*', 'CONTOUR_BEGIN'],
  ['*]', 'CONTOUR_END'],
  ['(*', 'INTERNAL_BEGIN'],
  ['*)', 'INTERNAL_END'],
  [';;', 'DOUBLE_SEMI'],
];

class ScsScanner {
  private readonly input: string;
  private pos = 0;
  private line = 1;
  private col = 1;

  constructor(input: string) {
    this.input = input;
  }

  tokenizeAll(): Token[] {
    if (this.input.charCodeAt(0) === 0xfeff) {
      this.pos = 1;
    }
    const tokens: Token[] = [];
    while (this.pos < this.input.length) {
      if (this.skipTrivia()) continue;
      tokens.push(this.scanNextToken());
    }
    tokens.push({ kind: 'EOF', value: '', line: this.line, column: this.col });
    return tokens;
  }

  private advance(count = 1): void {
    for (let i = 0; i < count; i++) {
      if (this.input[this.pos] === '\n') {
        this.line++;
        this.col = 1;
      } else {
        this.col++;
      }
      this.pos++;
    }
  }

  private skipTrivia(): boolean {
    const ch = this.input[this.pos]!;
    if (WHITESPACE.has(ch)) {
      this.advance(1);
      return true;
    }
    if (ch === '/' && this.input[this.pos + 1] === '/') {
      this.advance(2);
      while (this.pos < this.input.length && this.input[this.pos] !== '\n' && this.input[this.pos] !== '\r') {
        this.advance(1);
      }
      return true;
    }
    if (ch === '/' && this.input[this.pos + 1] === '*') {
      this.skipBlockComment();
      return true;
    }
    return false;
  }

  private skipBlockComment(): void {
    const cLine = this.line;
    const cCol = this.col;
    this.advance(2);
    while (this.pos < this.input.length) {
      if (this.input[this.pos] === '*' && this.input[this.pos + 1] === '/') {
        this.advance(2);
        return;
      }
      this.advance(1);
    }
    throw new ScsParseError('Unterminated block comment /* ... */', cLine, cCol);
  }

  private scanNextToken(): Token {
    const tokLine = this.line;
    const tokCol = this.col;
    const ch = this.input[this.pos]!;

    for (const [lit, kind] of TWO_CHAR_DELIMITERS) {
      if (this.input.startsWith(lit, this.pos)) {
        this.advance(2);
        return { kind, value: lit, line: tokLine, column: tokCol };
      }
    }

    // Variable and constant sc-links (`_[...]`, `_![...]!`, `[...]`, `![...]!`)
    if (ch === '_' && this.input[this.pos + 1] === '[') {
      if (this.input[this.pos + 2] === '*') throw new ScsParseError('"_[*" is not valid SCs syntax', tokLine, tokCol);
      this.advance(1);
      return this.scanContent(tokLine, tokCol, true, false);
    }
    if (ch === '_' && this.input.startsWith('_![', this.pos)) {
      this.advance(1);
      return this.scanContent(tokLine, tokCol, true, true);
    }
    if (ch === '[') return this.scanContent(tokLine, tokCol, false, false);
    if (this.input.startsWith('![', this.pos)) return this.scanContent(tokLine, tokCol, false, true);

    if (ch === '"') return this.scanQuotedLink(tokLine, tokCol);

    if (ch === ';') {
      this.advance(1);
      return { kind: 'SEMI', value: ';', line: tokLine, column: tokCol };
    }
    if (this.input.startsWith('::', this.pos)) {
      this.advance(2);
      return { kind: 'ATTR', value: '::', isVar: true, line: tokLine, column: tokCol };
    }
    if (ch === ':') {
      this.advance(1);
      return { kind: 'ATTR', value: ':', isVar: false, line: tokLine, column: tokCol };
    }

    const connector = this.tryScanConnector(tokLine, tokCol);
    if (connector !== undefined) return connector;

    const singleKind = SINGLE_CHAR_TOKENS[ch];
    if (singleKind !== undefined) {
      this.advance(1);
      return { kind: singleKind, value: ch, line: tokLine, column: tokCol };
    }

    if (ch === '@') return this.scanAlias(tokLine, tokCol);
    if (ID_SYSTEM_CHAR.test(ch)) return this.scanSystemId(tokLine, tokCol);

    throw new ScsParseError(`Unexpected character "${ch}"`, tokLine, tokCol);
  }

  private scanContent(startLine: number, startCol: number, isVar: boolean, isBang: boolean): Token {
    this.advance(isBang ? 2 : 1);
    const startIdx = this.pos;
    let first = true;
    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      if (isBang) {
        if (ch === ']') {
          if (this.input[this.pos + 1] === '!') {
            const raw = `[${this.input.slice(startIdx, this.pos)}]`;
            this.advance(2);
            return { kind: 'CONTENT', value: unescapeScsContent(raw), isVar, line: startLine, column: startCol };
          }
          throw new ScsParseError('Unescaped "]" inside sc-link content ![...]!', this.line, this.col);
        }
      } else if (ch === ']') {
        const raw = `[${this.input.slice(startIdx, this.pos)}]`;
        this.advance(1);
        return { kind: 'CONTENT', value: unescapeScsContent(raw), isVar, line: startLine, column: startCol };
      }

      if (first && ch === '*') {
        throw new ScsParseError(
          'Unescaped "*" cannot be the first character inside content [...]',
          startLine,
          startCol,
        );
      }
      first = false;

      if (ch === '\\') {
        const escaped = this.input[this.pos + 1];
        if (escaped === undefined || !ESCAPABLE_CONTENT.has(escaped)) {
          throw new ScsParseError(`Invalid escape "\\${escaped ?? ''}" inside sc-link content`, this.line, this.col);
        }
        this.advance(2);
        continue;
      }
      if (ch === '[') {
        throw new ScsParseError('Unescaped "[" inside sc-link content', this.line, this.col);
      }
      this.advance(1);
    }
    throw new ScsParseError('Unterminated sc-link content [...]', startLine, startCol);
  }

  private scanQuotedLink(startLine: number, startCol: number): Token {
    this.advance(1);
    let urlText = '';
    // Match ANTLR's `LINK : '"' (~('"') | '\\"' )* '"'`: greedily consume `\"`, but if no later
    // closing `"` exists before EOF, backtrack to the last `\"` so `\` is literal and `"` closes.
    let fallback: { pos: number; line: number; col: number; text: string } | undefined;
    while (this.pos < this.input.length) {
      const c = this.input[this.pos]!;
      if (c === '"') {
        this.advance(1);
        return { kind: 'LINK', value: urlText, line: startLine, column: startCol };
      }
      if (c === '\\' && this.input[this.pos + 1] === '"') {
        fallback = { pos: this.pos + 2, line: this.line, col: this.col + 2, text: `${urlText}\\` };
        urlText += '"';
        this.advance(2);
        continue;
      }
      urlText += c;
      this.advance(1);
    }
    if (fallback !== undefined) {
      this.pos = fallback.pos;
      this.line = fallback.line;
      this.col = fallback.col;
      return { kind: 'LINK', value: fallback.text, line: startLine, column: startCol };
    }
    throw new ScsParseError('Unterminated URL literal "..."', startLine, startCol);
  }

  private tryScanConnector(startLine: number, startCol: number): Token | undefined {
    for (const candidate of SCS_ALL_CONNECTORS_BY_LENGTH) {
      if (this.input.startsWith(candidate, this.pos)) {
        this.advance(candidate.length);
        return { kind: 'CONNECTOR', value: candidate, line: startLine, column: startCol };
      }
    }
    return undefined;
  }

  private scanAlias(startLine: number, startCol: number): Token {
    const startIdx = this.pos;
    this.advance(1);
    if (this.pos >= this.input.length || !ALIAS_CHAR.test(this.input[this.pos]!)) {
      throw new ScsParseError('Expected alias name after "@"', startLine, startCol);
    }
    while (this.pos < this.input.length && ALIAS_CHAR.test(this.input[this.pos]!)) this.advance(1);
    return { kind: 'ALIAS', value: this.input.slice(startIdx, this.pos), line: startLine, column: startCol };
  }

  private scanSystemId(startLine: number, startCol: number): Token {
    const startIdx = this.pos;
    while (this.pos < this.input.length && ID_SYSTEM_CHAR.test(this.input[this.pos]!)) this.advance(1);
    return { kind: 'ID_SYSTEM', value: this.input.slice(startIdx, this.pos), line: startLine, column: startCol };
  }
}

/** Tokenizes SCs 0.10 source text into a stream ending with `EOF`, throwing `ScsParseError` on lexical errors. */
export function tokenizeScs(input: string): Token[] {
  return new ScsScanner(input).tokenizeAll();
}
