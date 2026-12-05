/*
 * A strict lexico-structural validator for SCs text, derived from
 * `standards/scs-grammar/scs.g4`. It checks what a single-pass scanner can see:
 * token alphabet (connectors must match the grammar's `connector` rule exactly),
 * system identifier validity, content rules (`_[...]`, CONTENT_ESCAPED,
 * CONTENT_SYMBOL_FIRST_END), alias declarations strictly at sentence start before use,
 * `:` / `::` attribute positioning, and sentence-level structural balance.
 */

import assert from 'node:assert/strict';
import { isValidScsSystemIdtf, SCS_VALID_CONNECTORS } from '../../src/serialization/scs/mapping.ts';

const CONNECTORS_BY_LENGTH = [...SCS_VALID_CONNECTORS].sort((a, b) => b.length - a.length);
const IDENTIFIER_CHAR = /[a-zA-Z0-9_.]/;
const ALIAS_CHAR = /[a-zA-Z0-9_]/;
/** CONTENT_ESCAPED: a backslash may only precede these four characters. */
const ESCAPABLE = new Set(['[', ']', '\\', '*']);
const WHITESPACE = ' \t\n\r\u2028\u2029';

type TokenKind = 'identifier' | 'content' | 'url' | '@alias' | 'connector' | '=' | ':' | '(' | ')' | '[*' | '*]' | ';;';

export function assertValidScs(text: string): void {
  const fail = (message: string, at: number): never => {
    const lineStart = text.lastIndexOf('\n', Math.max(at - 1, 0)) + 1;
    const line = (text.slice(0, at).match(/\n/g)?.length ?? 0) + 1;
    assert.fail(`${message} (line ${line}, column ${at - lineStart + 1})`);
  };

  const tryConnector = (at: number): string | null => {
    for (const connector of CONNECTORS_BY_LENGTH) {
      if (text.startsWith(connector, at)) return connector;
    }
    return null;
  };

  const scanContentBody = (openBracketPos: number): number => {
    let p = openBracketPos + 1;
    if (text[p] === ']') return p + 1;
    if (text[p] === '*') fail('unescaped "*" as first content character conflicts with "[*"', p);
    while (p < text.length) {
      const inside = text[p] ?? '';
      if (inside === ']') return p + 1;
      if (inside === '\\') {
        const escaped = text[p + 1] ?? '';
        if (!ESCAPABLE.has(escaped)) fail(`content escape "\\${escaped}" is not allowed by CONTENT_ESCAPED`, p);
        p += 2;
        continue;
      }
      if (inside === '[') fail('unescaped "[" inside content', p);
      p++;
    }
    return fail('unterminated content opened here', openBracketPos);
  };

  let pos = 0;
  let contourDepth = 0;
  const bracketDepthStack: number[] = [0];
  const hasAssignStack: boolean[] = [false];
  let atSentenceStart = true;
  let lastToken: TokenKind | null = null;
  const declaredAliases = new Set<string>();

  const currentBracketDepth = (): number => bracketDepthStack[bracketDepthStack.length - 1] ?? 0;
  const setCurrentBracketDepth = (value: number): void => {
    bracketDepthStack[bracketDepthStack.length - 1] = value;
  };
  const currentHasAssign = (): boolean => hasAssignStack[hasAssignStack.length - 1] ?? false;
  const setCurrentHasAssign = (value: boolean): void => {
    hasAssignStack[hasAssignStack.length - 1] = value;
  };

  while (pos < text.length) {
    const char = text[pos] ?? '';
    if (WHITESPACE.includes(char)) {
      pos++;
      continue;
    }

    // Variable sc-link literal: `_[...]` (note: `_[*` is invalid).
    if (char === '_' && text[pos + 1] === '[') {
      if (text[pos + 2] === '*') fail('"_[*" is not valid SCs syntax', pos);
      pos = scanContentBody(pos + 1);
      lastToken = 'content';
      atSentenceStart = false;
      continue;
    }

    if (char === '[') {
      if (lastToken === 'identifier') fail('unexpected "[" immediately after identifier', pos);
      // "[*" is CONTOUR_BEGIN; that same rule forbids an unescaped "*" as the first content char.
      if (text[pos + 1] === '*') {
        contourDepth++;
        bracketDepthStack.push(0);
        hasAssignStack.push(false);
        pos += 2;
        lastToken = '[*';
        atSentenceStart = true;
        continue;
      }
      pos = scanContentBody(pos);
      lastToken = 'content';
      atSentenceStart = false;
      continue;
    }

    if (char === '*') {
      if (text.startsWith('*]', pos)) {
        if (currentBracketDepth() !== 0) fail('parentheses are not balanced before "*]"', pos);
        if (!atSentenceStart && lastToken !== '[*') fail('contour contents must end with ";;" before "*]"', pos);
        contourDepth--;
        if (contourDepth < 0) fail('contour depth went negative', pos);
        bracketDepthStack.pop();
        hasAssignStack.pop();
        pos += 2;
        lastToken = '*]';
        atSentenceStart = false;
        continue;
      }
      fail('unexpected "*" outside content and outside "[* … *]"', pos);
    }

    // Connectors are matched first, like the ANTLR lexer does (maximal munch): this is
    // what keeps "=>" from being read as the "=" delimiter followed by a stray ">".
    const connector = tryConnector(pos);
    if (connector !== null) {
      if (atSentenceStart) fail(`connector "${connector}" cannot start a sentence`, pos);
      if (lastToken === 'connector') fail(`consecutive connectors ending with "${connector}"`, pos);
      pos += connector.length;
      lastToken = 'connector';
      atSentenceStart = false;
      continue;
    }

    if (char === ';') {
      if (!text.startsWith(';;', pos)) fail('a lone ";" is not a token of scs.g4', pos);
      if (atSentenceStart) fail('empty sentence before ";;"', pos);
      if (currentBracketDepth() !== 0) fail('brackets are not balanced at the sentence terminator', pos);
      pos += 2;
      lastToken = ';;';
      atSentenceStart = true;
      setCurrentHasAssign(false);
      continue;
    }

    if (char === '(') {
      setCurrentBracketDepth(currentBracketDepth() + 1);
      pos++;
      lastToken = '(';
      atSentenceStart = false;
      continue;
    }
    if (char === ')') {
      if (lastToken === '(') fail('empty parentheses "()" are not allowed in scs.g4', pos);
      const nextDepth = currentBracketDepth() - 1;
      if (nextDepth < 0) fail('closing bracket without a matching opening one', pos);
      setCurrentBracketDepth(nextDepth);
      pos++;
      lastToken = ')';
      atSentenceStart = false;
      continue;
    }
    if (char === '=') {
      if (atSentenceStart) fail('"=" cannot appear at the start of a sentence', pos);
      if (currentBracketDepth() > 0) fail('"=" cannot appear inside parentheses', pos);
      if (currentHasAssign()) fail('duplicate "=" in the same sentence', pos);
      setCurrentHasAssign(true);
      pos++;
      lastToken = '=';
      atSentenceStart = false;
      continue;
    }
    if (char === '"') {
      const startUrl = pos;
      pos++;
      let closed = false;
      while (pos < text.length) {
        const inside = text[pos] ?? '';
        if (inside === '"') {
          pos++;
          closed = true;
          break;
        }
        if (inside === '\\') {
          pos += 2;
          continue;
        }
        pos++;
      }
      if (!closed) fail('unterminated URL literal opened here', startUrl);
      lastToken = 'url';
      atSentenceStart = false;
      continue;
    }

    if (char === ':') {
      if (lastToken !== 'identifier') fail('connector attribute ":" / "::" must immediately follow an identifier', pos);
      pos += text.startsWith('::', pos) ? 2 : 1;
      lastToken = ':';
      atSentenceStart = false;
      continue;
    }

    if (char === '@') {
      let end = pos + 1;
      while (end < text.length && ALIAS_CHAR.test(text[end] ?? '')) end++;
      if (end === pos + 1) fail('"@" is not followed by an alias name', pos);
      const name = text.slice(pos + 1, end);
      let look = end;
      while (look < text.length && WHITESPACE.includes(text[look] ?? '')) look++;
      // "@a = …" is a declaration ONLY at sentence start; "@a => b" is a usage because a
      // connector (which may start with "=" or "<") follows the alias.
      const nextConnector = tryConnector(look);
      const isAssign = nextConnector === null && (text[look] ?? '') === '=';
      if (isAssign) {
        if (!atSentenceStart) fail(`alias declaration "@${name} =" is only allowed at the start of a sentence`, pos);
        declaredAliases.add(name);
      } else if (!declaredAliases.has(name)) {
        fail(`alias "@${name}" is used before its declaration`, pos);
      }
      pos = end;
      lastToken = '@alias';
      atSentenceStart = false;
      continue;
    }

    if (IDENTIFIER_CHAR.test(char)) {
      let end = pos;
      while (end < text.length && IDENTIFIER_CHAR.test(text[end] ?? '')) end++;
      const ident = text.slice(pos, end);
      if (!isValidScsSystemIdtf(ident) && ident !== '...' && ident !== '_...') {
        fail(`invalid system identifier "${ident}"`, pos);
      }
      pos = end;
      lastToken = 'identifier';
      atSentenceStart = false;
      continue;
    }

    fail(`unexpected character "${char}" — outside the scs.g4 alphabet`, pos);
  }

  if (text.trim().length > 0) {
    if (contourDepth !== 0) assert.fail(`contours are not balanced: depth ${contourDepth} at the end of the file`);
    if (currentBracketDepth() !== 0) assert.fail('brackets are not balanced at the end of the file');
    assert.equal(lastToken, ';;', 'the last meaningful token must be ";;"');
  }
}
