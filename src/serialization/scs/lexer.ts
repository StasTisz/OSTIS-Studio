/*
 * SCs 0.10 lexer (`standards/scs-grammar/scs.g4`): whitespace, line and block comments,
 * contour and internal delimiters, sc-link content (`[...]`, `_[...]`, `![...]!`), URL literals
 * (`"..."`), sentence terminators, attribute colons, connectors (maximal munch over every
 * grammar connector), single-character punctuation, `@alias` and `ID_SYSTEM` names.
 * Pure ES2023 without DOM/Node dependencies.
 */

import { ScsParseError } from './error.ts';
import { SCS_ALL_CONNECTORS_BY_LENGTH, unescapeScsContent } from './mapping.ts';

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

export function tokenizeScs(input: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;
  let line = 1;
  let col = 1;

  const advance = (count = 1): void => {
    for (let i = 0; i < count; i++) {
      const ch = input[pos];
      if (ch === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      pos++;
    }
  };

  const scanContent = (startLine: number, startCol: number, isVar: boolean, isBang: boolean): Token => {
    // Consume '[' (or '![')
    advance(isBang ? 2 : 1);
    const startIdx = pos;
    let first = true;
    while (pos < input.length) {
      const ch = input[pos]!;
      if (isBang) {
        if (ch === ']') {
          if (input[pos + 1] === '!') {
            const raw = `[${input.slice(startIdx, pos)}]`;
            advance(2);
            return { kind: 'CONTENT', value: unescapeScsContent(raw), isVar, line: startLine, column: startCol };
          }
          throw new ScsParseError('Unescaped "]" inside sc-link content ![...]!', line, col);
        }
      } else if (ch === ']') {
        const raw = `[${input.slice(startIdx, pos)}]`;
        advance(1);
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
        const escaped = input[pos + 1];
        if (escaped === undefined || !ESCAPABLE_CONTENT.has(escaped)) {
          throw new ScsParseError(`Invalid escape "\\${escaped ?? ''}" inside sc-link content`, line, col);
        }
        advance(2);
        continue;
      }
      if (ch === '[') {
        throw new ScsParseError('Unescaped "[" inside sc-link content', line, col);
      }
      advance(1);
    }
    throw new ScsParseError('Unterminated sc-link content [...]', startLine, startCol);
  };

  while (pos < input.length) {
    const ch = input[pos]!;

    // Comments
    if (ch === '/' && input[pos + 1] === '/') {
      advance(2);
      while (pos < input.length && input[pos] !== '\n' && input[pos] !== '\r') advance(1);
      continue;
    }
    if (ch === '/' && input[pos + 1] === '*') {
      const cLine = line;
      const cCol = col;
      advance(2);
      let closed = false;
      while (pos < input.length) {
        if (input[pos] === '*' && input[pos + 1] === '/') {
          advance(2);
          closed = true;
          break;
        }
        advance(1);
      }
      if (!closed) throw new ScsParseError('Unterminated block comment /* ... */', cLine, cCol);
      continue;
    }

    if (WHITESPACE.has(ch)) {
      advance(1);
      continue;
    }

    const tokLine = line;
    const tokCol = col;

    // Contour and internal delimiters
    if (input.startsWith('[*', pos)) {
      advance(2);
      tokens.push({ kind: 'CONTOUR_BEGIN', value: '[*', line: tokLine, column: tokCol });
      continue;
    }
    if (input.startsWith('*]', pos)) {
      advance(2);
      tokens.push({ kind: 'CONTOUR_END', value: '*]', line: tokLine, column: tokCol });
      continue;
    }
    if (input.startsWith('(*', pos)) {
      advance(2);
      tokens.push({ kind: 'INTERNAL_BEGIN', value: '(*', line: tokLine, column: tokCol });
      continue;
    }
    if (input.startsWith('*)', pos)) {
      advance(2);
      tokens.push({ kind: 'INTERNAL_END', value: '*)', line: tokLine, column: tokCol });
      continue;
    }

    // Variable sc-link: `_[...]` or `_![...]!`
    if (ch === '_' && input[pos + 1] === '[') {
      if (input[pos + 2] === '*') throw new ScsParseError('"_[*" is not valid SCs syntax', tokLine, tokCol);
      advance(1); // consume '_'
      tokens.push(scanContent(tokLine, tokCol, true, false));
      continue;
    }
    if (ch === '_' && input.startsWith('_![', pos)) {
      advance(1);
      tokens.push(scanContent(tokLine, tokCol, true, true));
      continue;
    }

    // Constant sc-link: `[...]` or `![...]!`
    if (ch === '[') {
      tokens.push(scanContent(tokLine, tokCol, false, false));
      continue;
    }
    if (input.startsWith('![', pos)) {
      tokens.push(scanContent(tokLine, tokCol, false, true));
      continue;
    }

    // URL / quoted link: `"..."`
    if (ch === '"') {
      advance(1);
      let urlText = '';
      let closed = false;
      while (pos < input.length) {
        const c = input[pos]!;
        if (c === '"') {
          advance(1);
          closed = true;
          break;
        }
        if (c === '\\' && input[pos + 1] === '"') {
          urlText += '"';
          advance(2);
          continue;
        }
        urlText += c;
        advance(1);
      }
      if (!closed) throw new ScsParseError('Unterminated URL literal "..."', tokLine, tokCol);
      tokens.push({ kind: 'LINK', value: urlText, line: tokLine, column: tokCol });
      continue;
    }

    // Sentence terminators & attributes
    if (input.startsWith(';;', pos)) {
      advance(2);
      tokens.push({ kind: 'DOUBLE_SEMI', value: ';;', line: tokLine, column: tokCol });
      continue;
    }
    if (ch === ';') {
      advance(1);
      tokens.push({ kind: 'SEMI', value: ';', line: tokLine, column: tokCol });
      continue;
    }
    if (input.startsWith('::', pos)) {
      advance(2);
      tokens.push({ kind: 'ATTR', value: '::', isVar: true, line: tokLine, column: tokCol });
      continue;
    }
    if (ch === ':') {
      advance(1);
      tokens.push({ kind: 'ATTR', value: ':', isVar: false, line: tokLine, column: tokCol });
      continue;
    }

    // Maximal-munch multi-char connectors (must precede '=', '<', '>', etc.)
    let matchedConnector: string | undefined;
    for (const c of SCS_ALL_CONNECTORS_BY_LENGTH) {
      if (input.startsWith(c, pos)) {
        matchedConnector = c;
        break;
      }
    }
    if (matchedConnector !== undefined) {
      advance(matchedConnector.length);
      tokens.push({ kind: 'CONNECTOR', value: matchedConnector, line: tokLine, column: tokCol });
      continue;
    }

    const singleKind = SINGLE_CHAR_TOKENS[ch];
    if (singleKind !== undefined) {
      advance(1);
      tokens.push({ kind: singleKind, value: ch, line: tokLine, column: tokCol });
      continue;
    }

    if (ch === '@') {
      const startIdx = pos;
      advance(1);
      if (pos >= input.length || !ALIAS_CHAR.test(input[pos]!)) {
        throw new ScsParseError('Expected alias name after "@"', tokLine, tokCol);
      }
      while (pos < input.length && ALIAS_CHAR.test(input[pos]!)) advance(1);
      tokens.push({ kind: 'ALIAS', value: input.slice(startIdx, pos), line: tokLine, column: tokCol });
      continue;
    }

    if (ID_SYSTEM_CHAR.test(ch)) {
      const startIdx = pos;
      while (pos < input.length && ID_SYSTEM_CHAR.test(input[pos]!)) advance(1);
      tokens.push({ kind: 'ID_SYSTEM', value: input.slice(startIdx, pos), line: tokLine, column: tokCol });
      continue;
    }

    throw new ScsParseError(`Unexpected character "${ch}"`, tokLine, tokCol);
  }

  tokens.push({ kind: 'EOF', value: '', line, column: col });
  return tokens;
}
