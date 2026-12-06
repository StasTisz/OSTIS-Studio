/*
 * A strict lexico-structural validator for SCs text, derived from
 * `standards/scs-grammar/scs.g4`. It checks what a single-pass scanner can see:
 * token alphabet (connectors must match the grammar's `connector` rule exactly),
 * system identifier validity, content rules (`_[...]`, CONTENT_ESCAPED,
 * CONTENT_SYMBOL_FIRST_END), alias declarations strictly at sentence start before use,
 * `:` / `::` attribute positioning, level-4 `;` predicate/target lists, `(* ... *)`
 * internal sentence blocks, and sentence-level structural balance.
 */

import assert from 'node:assert/strict';
import { isValidScsSystemIdtf, SCS_VALID_CONNECTORS } from '../../src/serialization/scs/mapping.ts';

const CONNECTORS_BY_LENGTH = [...SCS_VALID_CONNECTORS].sort((a, b) => b.length - a.length);
const IDENTIFIER_CHAR = /[a-zA-Z0-9_.]/;
const ALIAS_CHAR = /[a-zA-Z0-9_]/;
/** CONTENT_ESCAPED: a backslash may only precede these four characters. */
const ESCAPABLE = new Set(['[', ']', '\\', '*']);
const WHITESPACE = ' \t\n\r\u2028\u2029';

type TokenKind =
  | 'identifier'
  | 'content'
  | 'url'
  | '@alias'
  | 'connector'
  | '='
  | ':'
  | ';'
  | '('
  | ')'
  | '[*'
  | '*]'
  | '(*'
  | '*)'
  | '{'
  | '}'
  | ';;';

interface BlockFrame {
  kind: 'root' | 'contour' | 'internal' | 'set';
  parenDepth: number;
  hasAssign: boolean;
  atSentenceStart: boolean;
  sentenceCount: number;
}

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
  const frames: BlockFrame[] = [
    { kind: 'root', parenDepth: 0, hasAssign: false, atSentenceStart: true, sentenceCount: 0 },
  ];
  let lastToken: TokenKind | null = null;
  const declaredAliases = new Set<string>();

  const topFrame = (): BlockFrame => frames[frames.length - 1]!;

  while (pos < text.length) {
    const char = text[pos] ?? '';
    if (WHITESPACE.includes(char)) {
      pos++;
      continue;
    }

    // Comments defined on HIDDEN channel by `standards/scs-grammar/scs.g4`
    if (char === '/' && text[pos + 1] === '/') {
      const nl = text.indexOf('\n', pos + 2);
      pos = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (char === '/' && text[pos + 1] === '*') {
      const close = text.indexOf('*/', pos + 2);
      if (close === -1) fail('unterminated block comment /* ... */', pos);
      pos = close + 2;
      continue;
    }

    const frame = topFrame();

    // Variable sc-link literal: `_[...]` (note: `_[*` is invalid).
    if (char === '_' && text[pos + 1] === '[') {
      if (text[pos + 2] === '*') fail('"_[*" is not valid SCs syntax', pos);
      pos = scanContentBody(pos + 1);
      lastToken = 'content';
      frame.atSentenceStart = false;
      continue;
    }

    if (char === '[') {
      if (lastToken === 'identifier') fail('unexpected "[" immediately after identifier', pos);
      // "[*" is CONTOUR_BEGIN; that same rule forbids an unescaped "*" as the first content char.
      if (text[pos + 1] === '*') {
        frames.push({ kind: 'contour', parenDepth: 0, hasAssign: false, atSentenceStart: true, sentenceCount: 0 });
        pos += 2;
        lastToken = '[*';
        continue;
      }
      pos = scanContentBody(pos);
      lastToken = 'content';
      frame.atSentenceStart = false;
      continue;
    }

    if (char === '*') {
      if (text.startsWith('*]', pos)) {
        if (frame.kind !== 'contour') fail('"*]" without a matching "[*"', pos);
        if (frame.parenDepth !== 0) fail('parentheses are not balanced before "*]"', pos);
        if (!frame.atSentenceStart && lastToken !== '[*') fail('contour contents must end with ";;" before "*]"', pos);
        frames.pop();
        pos += 2;
        lastToken = '*]';
        topFrame().atSentenceStart = false;
        continue;
      }
      if (text.startsWith('*)', pos)) {
        if (frame.kind !== 'internal') fail('"*)" without a matching "(*"', pos);
        if (frame.parenDepth !== 0) fail('parentheses are not balanced before "*)"', pos);
        if (!frame.atSentenceStart || frame.sentenceCount === 0) {
          fail('internal sentence block "(* ... *)" must contain at least one ";;"-terminated sentence', pos);
        }
        frames.pop();
        pos += 2;
        lastToken = '*)';
        topFrame().atSentenceStart = false;
        continue;
      }
      fail('unexpected "*" outside content and outside "[* … *]" / "(* … *)"', pos);
    }

    // Connectors are matched first, like the ANTLR lexer does (maximal munch): this is
    // what keeps "=>" from being read as the "=" delimiter followed by a stray ">".
    const connector = tryConnector(pos);
    if (connector !== null) {
      if (frame.atSentenceStart && frame.kind === 'root') {
        fail(`connector "${connector}" cannot start a sentence`, pos);
      }
      if (lastToken === 'connector') fail(`consecutive connectors ending with "${connector}"`, pos);
      pos += connector.length;
      lastToken = 'connector';
      frame.atSentenceStart = false;
      continue;
    }

    if (char === ';') {
      if (text.startsWith(';;', pos)) {
        if (frame.kind === 'set') fail('";;" is not allowed directly inside "{ ... }"', pos);
        if (frame.atSentenceStart) fail('empty sentence before ";;"', pos);
        if (lastToken === ';') fail('trailing ";" before ";;"', pos);
        if (frame.parenDepth !== 0) fail('brackets are not balanced at the sentence terminator', pos);
        pos += 2;
        lastToken = ';;';
        frame.atSentenceStart = true;
        frame.hasAssign = false;
        frame.sentenceCount++;
        continue;
      }
      // Single ';' is valid only at sentence/set level (never inside '(...)') as a separator.
      if (frame.parenDepth !== 0) fail('a lone ";" cannot appear inside parentheses', pos);
      if (
        frame.atSentenceStart ||
        lastToken === '{' ||
        lastToken === ';' ||
        lastToken === 'connector' ||
        lastToken === ':' ||
        lastToken === '='
      ) {
        fail('unexpected ";" without a preceding clause', pos);
      }
      pos += 1;
      lastToken = ';';
      continue;
    }

    if (char === '{') {
      frames.push({ kind: 'set', parenDepth: 0, hasAssign: false, atSentenceStart: false, sentenceCount: 0 });
      pos++;
      lastToken = '{';
      frame.atSentenceStart = false;
      continue;
    }

    if (char === '}') {
      if (frame.kind !== 'set') fail('"}" without a matching "{"', pos);
      if (frame.parenDepth !== 0) fail('parentheses are not balanced before "}"', pos);
      if (lastToken === '{') fail('empty set "{ }" is not allowed in scs.g4', pos);
      if (lastToken === ';' || lastToken === ':' || lastToken === 'connector') {
        fail('unexpected "}" after incomplete set element', pos);
      }
      frames.pop();
      pos++;
      lastToken = '}';
      topFrame().atSentenceStart = false;
      continue;
    }

    if (char === '(') {
      if (text[pos + 1] === '*') {
        const allowNestedInternal = frame.kind === 'internal' && frame.atSentenceStart;
        if (
          !allowNestedInternal &&
          lastToken !== 'identifier' &&
          lastToken !== 'content' &&
          lastToken !== 'url' &&
          lastToken !== '@alias' &&
          lastToken !== ')' &&
          lastToken !== '}' &&
          lastToken !== '*]' &&
          lastToken !== '*)'
        ) {
          fail('"(*" must attach to a term or open a nested internal sentence', pos);
        }
        frames.push({ kind: 'internal', parenDepth: 0, hasAssign: false, atSentenceStart: true, sentenceCount: 0 });
        pos += 2;
        lastToken = '(*';
        continue;
      }
      frame.parenDepth++;
      pos++;
      lastToken = '(';
      frame.atSentenceStart = false;
      continue;
    }
    if (char === ')') {
      if (lastToken === '(') fail('empty parentheses "()" are not allowed in scs.g4', pos);
      if (frame.parenDepth - 1 < 0) fail('closing bracket without a matching opening one', pos);
      frame.parenDepth--;
      pos++;
      lastToken = ')';
      frame.atSentenceStart = false;
      continue;
    }
    if (char === '=') {
      if (frame.atSentenceStart) fail('"=" cannot appear at the start of a sentence', pos);
      if (frame.parenDepth > 0) fail('"=" cannot appear inside parentheses', pos);
      if (frame.hasAssign) fail('duplicate "=" in the same sentence', pos);
      frame.hasAssign = true;
      pos++;
      lastToken = '=';
      frame.atSentenceStart = false;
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
      frame.atSentenceStart = false;
      continue;
    }

    if (char === ':') {
      if (lastToken !== 'identifier') fail('connector attribute ":" / "::" must immediately follow an identifier', pos);
      pos += text.startsWith('::', pos) ? 2 : 1;
      lastToken = ':';
      frame.atSentenceStart = false;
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
        if (!frame.atSentenceStart)
          fail(`alias declaration "@${name} =" is only allowed at the start of a sentence`, pos);
        declaredAliases.add(name);
      } else if (!declaredAliases.has(name)) {
        fail(`alias "@${name}" is used before its declaration`, pos);
      }
      pos = end;
      lastToken = '@alias';
      frame.atSentenceStart = false;
      continue;
    }

    if (IDENTIFIER_CHAR.test(char)) {
      let end = pos;
      while (end < text.length && IDENTIFIER_CHAR.test(text[end] ?? '')) end++;
      const ident = text.slice(pos, end);
      if (
        !frame.atSentenceStart &&
        (lastToken === 'identifier' ||
          lastToken === 'content' ||
          lastToken === 'url' ||
          lastToken === '@alias' ||
          lastToken === ')' ||
          lastToken === '}' ||
          lastToken === '*]' ||
          lastToken === '*)')
      ) {
        fail(`unexpected identifier "${ident}" without a preceding connector or ";;"`, pos);
      }
      if (!isValidScsSystemIdtf(ident) && ident !== '...' && ident !== '_...') {
        fail(`invalid system identifier "${ident}"`, pos);
      }
      pos = end;
      lastToken = 'identifier';
      frame.atSentenceStart = false;
      continue;
    }

    fail(`unexpected character "${char}" — outside the scs.g4 alphabet`, pos);
  }

  if (text.trim().length > 0) {
    if (frames.length !== 1) {
      const top = topFrame();
      if (top.kind === 'contour') assert.fail(`contours are not balanced: unclosed contour at the end of the file`);
      if (top.kind === 'set') assert.fail(`set "{ ... }" is not closed at the end of the file`);
      assert.fail(`internal sentence block "(* ... *)" is not closed at the end of the file`);
    }
    if (frames[0]!.parenDepth !== 0) assert.fail('brackets are not balanced at the end of the file');
    assert.equal(lastToken, ';;', 'the last meaningful token must be ";;"');
  }
}
