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
import { ScType } from '../../src/core/types.ts';
import {
  isValidScsSystemIdtf,
  isValidScsUrlLiteral,
  mapScsKeynodeToScType,
  SCS_NODE_TYPE_KEYNODES,
  SCS_RESERVED_KEYNODES,
  SCS_VALID_CONNECTORS,
} from '../../src/serialization/scs/mapping.ts';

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

interface ParenFrame {
  subject: string | null;
  connector: string | null;
  hasTarget: boolean;
  targetIdent: string | null;
}

interface BlockFrame {
  kind: 'root' | 'contour' | 'internal' | 'set';
  parenStack: ParenFrame[];
  hasAssign: boolean;
  hasClause: boolean;
  clauseHasTarget: boolean;
  atSentenceStart: boolean;
  sentenceCount: number;
  clauseSubject: string | null;
  clauseConnector: string | null;
  clauseHasAttr: boolean;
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

  const makeFrame = (kind: BlockFrame['kind'], subject: string | null = null): BlockFrame => ({
    kind,
    parenStack: [],
    hasAssign: false,
    hasClause: false,
    clauseHasTarget: false,
    atSentenceStart: kind !== 'set',
    sentenceCount: 0,
    clauseSubject: subject,
    clauseConnector: null,
    clauseHasAttr: false,
  });

  const markTermSeen = (frame: BlockFrame, ident: string | null = null): void => {
    const pf = frame.parenStack[frame.parenStack.length - 1];
    if (pf !== undefined) {
      if (pf.connector === null) pf.subject = ident;
      else {
        pf.hasTarget = true;
        pf.targetIdent = ident;
      }
      return;
    }
    if (frame.hasClause) frame.clauseHasTarget = true;
  };

  let pos = 0;
  const frames: BlockFrame[] = [makeFrame('root')];
  let lastToken: TokenKind | null = null;
  let lastIdent: string | null = null;
  const declaredAliases = new Set<string>();
  const declaredNodeTypes = new Map<string, ScType>();

  const topFrame = (): BlockFrame => frames[frames.length - 1]!;

  const recordDeclaredType = (id: string, keynode: string, at: number): void => {
    if (id === '...' || id === '_...') return;
    const bits = mapScsKeynodeToScType(keynode);
    if (bits === undefined) return;
    const next = ScType.from(bits);
    const prev = declaredNodeTypes.get(id);
    if (prev !== undefined) {
      const merged = prev.combine(next);
      if (merged === null) {
        return fail(`conflicting node type declaration "${keynode}" for "${id}"`, at);
      }
      declaredNodeTypes.set(id, merged);
    } else {
      declaredNodeTypes.set(id, next);
    }
  };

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

    // Variable sc-link literal: `_[...]` or `_ [...]` (`scs.g4:51` + `WS -> HIDDEN`; `_[*` is invalid).
    if (char === '_') {
      let look = pos + 1;
      while (look < text.length && WHITESPACE.includes(text[look] ?? '')) look++;
      if (text[look] === '[') {
        if (text[look + 1] === '*') fail('"_[*" is not valid SCs syntax', pos);
        if (lastToken === '=' && frame.parenStack.length === 0 && frame.clauseSubject !== null) {
          recordDeclaredType(frame.clauseSubject, 'sc_link', pos);
        }
        pos = scanContentBody(look);
        lastToken = 'content';
        lastIdent = null;
        frame.atSentenceStart = false;
        markTermSeen(frame);
        continue;
      }
    }

    if (char === '[') {
      if (lastToken === 'identifier') fail('unexpected "[" immediately after identifier', pos);
      // "[*" is CONTOUR_BEGIN; that same rule forbids an unescaped "*" as the first content char.
      if (text[pos + 1] === '*') {
        if (lastToken === '=' && frame.parenStack.length === 0 && frame.clauseSubject !== null) {
          recordDeclaredType(frame.clauseSubject, 'sc_node_structure', pos);
        }
        frames.push(makeFrame('contour'));
        pos += 2;
        lastToken = '[*';
        lastIdent = null;
        continue;
      }
      if (lastToken === '=' && frame.parenStack.length === 0 && frame.clauseSubject !== null) {
        recordDeclaredType(frame.clauseSubject, 'sc_link', pos);
      }
      pos = scanContentBody(pos);
      lastToken = 'content';
      lastIdent = null;
      frame.atSentenceStart = false;
      markTermSeen(frame);
      continue;
    }

    if (char === '*') {
      if (text.startsWith('*]', pos)) {
        if (frame.kind !== 'contour') fail('"*]" without a matching "[*"', pos);
        if (frame.parenStack.length !== 0) fail('parentheses are not balanced before "*]"', pos);
        if (!frame.atSentenceStart && lastToken !== '[*') fail('contour contents must end with ";;" before "*]"', pos);
        frames.pop();
        pos += 2;
        lastToken = '*]';
        lastIdent = null;
        topFrame().atSentenceStart = false;
        markTermSeen(topFrame());
        continue;
      }
      if (text.startsWith('*)', pos)) {
        if (frame.kind !== 'internal') fail('"*)" without a matching "(*"', pos);
        if (frame.parenStack.length !== 0) fail('parentheses are not balanced before "*)"', pos);
        if (!frame.atSentenceStart || frame.sentenceCount === 0) {
          fail('internal sentence block "(* ... *)" must contain at least one ";;"-terminated sentence', pos);
        }
        frames.pop();
        pos += 2;
        lastToken = '*)';
        lastIdent = null;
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
      const pf = frame.parenStack[frame.parenStack.length - 1];
      if (pf !== undefined) {
        if (pf.connector !== null) fail(`unexpected second connector "${connector}" inside "(...)"`, pos);
        pf.connector = connector;
      } else {
        if (frame.kind === 'set') fail(`connector "${connector}" is not allowed directly inside "{ ... }"`, pos);
        if (frame.clauseHasTarget) {
          fail(`unexpected connector "${connector}" after clause target without ";"`, pos);
        }
        if (frame.hasAssign && lastToken !== ';') {
          fail(`unexpected connector "${connector}" after "=" assignment`, pos);
        }
        frame.hasClause = true;
        frame.clauseHasTarget = false;
        frame.clauseConnector = connector;
        frame.clauseHasAttr = false;
      }
      pos += connector.length;
      lastToken = 'connector';
      lastIdent = null;
      frame.atSentenceStart = false;
      continue;
    }

    if (char === ';') {
      if (text.startsWith(';;', pos)) {
        if (frame.kind === 'set') fail('";;" is not allowed directly inside "{ ... }"', pos);
        if (frame.atSentenceStart) fail('empty sentence before ";;"', pos);
        if (lastToken === ';') fail('trailing ";" before ";;"', pos);
        if (lastToken === 'connector' || lastToken === '=' || lastToken === ':') {
          fail(`incomplete sentence ending with "${lastToken}" before ";;"`, pos);
        }
        if (frame.parenStack.length !== 0) fail('brackets are not balanced at the sentence terminator', pos);
        if (!frame.hasClause && !(frame.kind === 'internal' && lastToken === '*)')) {
          fail('sentence must contain a connector or assignment before ";;"', pos);
        }
        pos += 2;
        lastToken = ';;';
        lastIdent = null;
        frame.atSentenceStart = true;
        frame.hasAssign = false;
        frame.hasClause = false;
        frame.clauseHasTarget = false;
        if (frame.kind !== 'internal') frame.clauseSubject = null;
        frame.clauseConnector = null;
        frame.clauseHasAttr = false;
        frame.sentenceCount++;
        continue;
      }
      // Single ';' is valid only at sentence/set level (never inside '(...)') as a separator.
      if (frame.parenStack.length !== 0) fail('a lone ";" cannot appear inside parentheses', pos);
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
      frame.clauseHasTarget = false;
      pos += 1;
      lastToken = ';';
      lastIdent = null;
      continue;
    }

    if (char === '{') {
      frames.push(makeFrame('set'));
      pos++;
      lastToken = '{';
      lastIdent = null;
      frame.atSentenceStart = false;
      continue;
    }

    if (char === '}') {
      if (frame.kind !== 'set') fail('"}" without a matching "{"', pos);
      if (frame.parenStack.length !== 0) fail('parentheses are not balanced before "}"', pos);
      if (lastToken === '{') fail('empty set "{ }" is not allowed in scs.g4', pos);
      if (lastToken === ';' || lastToken === ':' || lastToken === 'connector') {
        fail('unexpected "}" after incomplete set element', pos);
      }
      frames.pop();
      pos++;
      lastToken = '}';
      lastIdent = null;
      topFrame().atSentenceStart = false;
      markTermSeen(topFrame());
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
        if (!allowNestedInternal && frame.kind !== 'set' && !frame.hasClause) {
          fail('internal sentence block "(* ... *)" is not allowed on sentence subject (rejected by sc-builder)', pos);
        }
        const internalSubject = allowNestedInternal
          ? frame.clauseSubject
          : lastToken === 'identifier'
            ? lastIdent
            : null;
        frames.push(makeFrame('internal', internalSubject));
        pos += 2;
        lastToken = '(*';
        lastIdent = null;
        continue;
      }
      frame.parenStack.push({ subject: null, connector: null, hasTarget: false, targetIdent: null });
      pos++;
      lastToken = '(';
      lastIdent = null;
      frame.atSentenceStart = false;
      continue;
    }
    if (char === ')') {
      if (lastToken === '(') fail('empty parentheses "()" are not allowed in scs.g4', pos);
      if (lastToken === 'connector' || lastToken === ':' || lastToken === '=') {
        fail(`incomplete expression ending with "${lastToken}" before ")"`, pos);
      }
      const pf = frame.parenStack.pop();
      if (pf === undefined) return fail('closing bracket without a matching opening one', pos);
      if (pf.connector === null || !pf.hasTarget) {
        fail('connector expression "(...)" must contain a connector and target', pos);
      }
      if (
        (pf.connector === '->' && pf.subject !== null && SCS_NODE_TYPE_KEYNODES.has(pf.subject)) ||
        (pf.connector === '<-' && pf.targetIdent !== null && SCS_NODE_TYPE_KEYNODES.has(pf.targetIdent))
      ) {
        fail('type declaration arc cannot be used inside connector expression "(...)" (rejected by sc-builder)', pos);
      }
      pos++;
      lastToken = ')';
      lastIdent = null;
      frame.atSentenceStart = false;
      markTermSeen(frame);
      continue;
    }
    if (char === '=') {
      if (frame.atSentenceStart) fail('"=" cannot appear at the start of a sentence', pos);
      if (frame.parenStack.length > 0) fail('"=" cannot appear inside parentheses', pos);
      if (frame.hasAssign) fail('duplicate "=" in the same sentence', pos);
      if (frame.hasClause) fail('"=" cannot appear after a connector in the same sentence', pos);
      frame.hasAssign = true;
      frame.hasClause = true;
      pos++;
      lastToken = '=';
      lastIdent = null;
      frame.atSentenceStart = false;
      continue;
    }
    if (char === '"') {
      const startUrl = pos;
      pos++;
      let closed = false;
      let rawUrl = '';
      while (pos < text.length) {
        const inside = text[pos] ?? '';
        if (inside === '"') {
          pos++;
          closed = true;
          break;
        }
        // `scs.g4:426` LINK: only `\"` is an escape; `\\` is NOT an escape!
        if (inside === '\\' && text[pos + 1] === '"') {
          rawUrl += '"';
          pos += 2;
          continue;
        }
        rawUrl += inside;
        pos++;
      }
      if (!closed) fail('unterminated URL literal opened here', startUrl);
      if (!isValidScsUrlLiteral(rawUrl)) {
        fail(`invalid URL literal "${rawUrl}" (must have scheme://, no CR/LF, and no trailing backslash)`, startUrl);
      }
      if (lastToken === '=' && frame.parenStack.length === 0 && frame.clauseSubject !== null) {
        recordDeclaredType(frame.clauseSubject, 'sc_link', startUrl);
      }
      lastToken = 'url';
      lastIdent = null;
      frame.atSentenceStart = false;
      markTermSeen(frame);
      continue;
    }

    if (char === ':') {
      if (lastToken !== 'identifier') fail('connector attribute ":" / "::" must immediately follow an identifier', pos);
      if (lastIdent !== null && SCS_RESERVED_KEYNODES.has(lastIdent)) {
        fail(`reserved keynode "${lastIdent}" cannot be used as an SCs attribute`, pos);
      }
      if (frame.parenStack.length === 0) {
        frame.clauseHasAttr = true;
        if (
          frame.clauseConnector === '->' &&
          frame.clauseSubject !== null &&
          SCS_NODE_TYPE_KEYNODES.has(frame.clauseSubject)
        ) {
          fail(
            `type keynode "${frame.clauseSubject}" cannot have an attributed "->" membership arc (rejected by sc-builder)`,
            pos,
          );
        }
      }
      pos += text.startsWith('::', pos) ? 2 : 1;
      lastToken = ':';
      lastIdent = null;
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
      lastIdent = null;
      frame.atSentenceStart = false;
      markTermSeen(frame);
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
      // Look ahead: if followed by ':', this identifier is an attribute, not a target.
      let look = end;
      while (look < text.length && WHITESPACE.includes(text[look] ?? '')) look++;
      const isAttrIdent = text[look] === ':';
      if (frame.parenStack.length === 0) {
        if (frame.atSentenceStart && frame.kind !== 'internal') {
          frame.clauseSubject = ident;
        } else if (!isAttrIdent) {
          if (frame.clauseHasAttr && frame.clauseConnector === '<-' && SCS_NODE_TYPE_KEYNODES.has(ident)) {
            fail(`type keynode "${ident}" cannot have an attributed "<-" membership arc (rejected by sc-builder)`, pos);
          }
          if (!frame.clauseHasAttr && frame.clauseSubject !== null) {
            if (frame.clauseConnector === '<-' && SCS_NODE_TYPE_KEYNODES.has(ident)) {
              recordDeclaredType(frame.clauseSubject, ident, pos);
            } else if (frame.clauseConnector === '->' && SCS_NODE_TYPE_KEYNODES.has(frame.clauseSubject)) {
              recordDeclaredType(ident, frame.clauseSubject, pos);
            }
          }
        }
      }
      if (!isAttrIdent) markTermSeen(frame, ident);
      pos = end;
      lastToken = 'identifier';
      lastIdent = ident;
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
    if (frames[0]!.parenStack.length !== 0) assert.fail('brackets are not balanced at the end of the file');
    assert.equal(lastToken, ';;', 'the last meaningful token must be ";;"');
  }
}
