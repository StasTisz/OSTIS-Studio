/*
 * Recursive-descent parser for SCs 0.10 (`standards/scs-grammar/scs.g4`) over the token stream
 * from `lexer.ts`, producing the IR in `ir.ts` via `parserSemantics.ts`. The grammar rules it implements:
 *
 *   sentence            := sentence_lvl1 | sentence_assign | sentence_assign_link
 *                        | sentence_assign_contour | sentence_lvl_common
 *   sentence_lvl_common := idtf_common sentence_lvl_4_list_item (';' sentence_lvl_4_list_item)*
 *   idtf_common         := idtf_alias | idtf_system | content | contour | '(' triple ')'
 *                        | '{' set '}' | '<' vector '>' | type '#' name
 *   internal sentences  := '(' '*' connector attr_list? idtf_list ';;' ... '*' ')'
 *
 * The order of alternatives and the LL(2) lookaheads (`;` followed by a connector) are the ones
 * that proved necessary for real ontology files; the golden tests pin the resulting output.
 */

import { NO_PARENT } from '../../core/document.ts';
import { ScType } from '../../core/types.ts';
import { ScsParseError } from './error.ts';
import type { IrAttr, IrRef, ScsIr } from './ir.ts';
import type { Token, TokenKind } from './lexer.ts';
import { tokenizeScs } from './lexer.ts';
import { mapScsKeynodeToScType, SCS_RESERVED_KEYNODES } from './mapping.ts';
import { ParserSemantics, scsLevel1ConnectorToScType } from './parserSemantics.ts';

/** True when `t` is an SCs connector token (including deprecated `<` / `>` tokens). */
export function isConnectorToken(t: Token): boolean {
  return t.kind === 'CONNECTOR' || t.kind === 'LT' || t.kind === 'GT';
}

/** Recursive-descent LL(2) parser implementing `standards/scs-grammar/scs.g4` into `ScsIr`. */
export class ScsParser {
  private readonly tokens: readonly Token[];
  private readonly sem = new ParserSemantics();
  private cursor = 0;

  constructor(input: string) {
    this.tokens = tokenizeScs(input);
  }

  parse(): ScsIr {
    while (this.peek().kind !== 'EOF') {
      this.parseSentence(NO_PARENT);
      this.expect('DOUBLE_SEMI', 'Expected ";;" at end of SCs sentence');
    }
    return this.sem.toIr();
  }

  /* ----------------------------------------------------------- token cursor */

  private peek(offset = 0): Token {
    return this.tokens[this.cursor + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private advance(): Token {
    const t = this.peek(0);
    if (t.kind !== 'EOF') this.cursor++;
    return t;
  }

  private expect(kind: TokenKind, message?: string): Token {
    const t = this.peek();
    if (t.kind !== kind) {
      throw new ScsParseError(message ?? `Expected ${kind}, got ${t.kind} ("${t.value}")`, t.line, t.column);
    }
    return this.advance();
  }

  /* ------------------------------------------------------------- grammar */

  private parseAttrList(): IrAttr[] {
    const attrs: IrAttr[] = [];
    while (this.peek(0).kind === 'ID_SYSTEM' && this.peek(1).kind === 'ATTR') {
      const idTok = this.advance();
      const attrTok = this.advance();
      attrs.push({ name: idTok.value, isVar: Boolean(attrTok.isVar) });
    }
    return attrs;
  }

  private parseConnector(): string {
    const t = this.peek();
    if (!isConnectorToken(t)) {
      throw new ScsParseError(`Expected SCs connector, got ${t.kind} ("${t.value}")`, t.line, t.column);
    }
    return this.advance().value;
  }

  private isLvl1TripleStart(): boolean {
    let i = 0;
    const first = this.peek(i);
    if (first.kind === 'ID_SYSTEM' && this.peek(i + 1).kind === 'HASH' && this.peek(i + 2).kind === 'ID_SYSTEM') {
      i += 3;
    } else if (first.kind === 'CONTENT' || first.kind === 'LINK') {
      i += 1;
    } else {
      return false;
    }
    return this.peek(i).kind === 'PIPE';
  }

  private parseIdtfLvl1(scopeIrId: string): IrRef {
    const t = this.peek();
    if (t.kind === 'CONTENT') {
      this.advance();
      return { kind: 'link', key: this.sem.nextIrId('link'), data: t.value, isVar: Boolean(t.isVar) };
    }
    if (t.kind === 'LINK') {
      this.advance();
      return { kind: 'link', key: this.sem.nextIrId('link'), data: t.value, isVar: false, url: true };
    }
    if (t.kind === 'ID_SYSTEM') {
      const prefix = this.advance();
      if (!SCS_RESERVED_KEYNODES.has(prefix.value)) {
        throw new ScsParseError(`Unknown level-1 type prefix "${prefix.value}"`, prefix.line, prefix.column);
      }
      this.sem.warnIfDeprecatedKeynode(prefix.value);
      this.expect('HASH', `Expected '#' after level-1 type prefix "${prefix.value}"`);
      const nameTok = this.expect('ID_SYSTEM', 'Expected system identifier after "#"');
      const scTypeBits = mapScsKeynodeToScType(prefix.value);
      if (scTypeBits !== undefined) this.sem.recordDeclaredType(scopeIrId, nameTok.value, scTypeBits);
      return { kind: 'symbol', name: nameTok.value };
    }
    throw new ScsParseError(`Expected level-1 identifier, got ${t.kind}`, t.line, t.column);
  }

  private parseAtomic(_scopeIrId: string): IrRef {
    const t = this.peek();
    if (t.kind === 'ALIAS') {
      this.advance();
      return this.sem.resolveAlias(t.value, t);
    }
    if (t.kind === 'ID_SYSTEM') {
      this.advance();
      if (t.value === '...' || t.value === '_...') {
        return { kind: 'anon', key: this.sem.nextIrId('anon'), isVar: t.value === '_...' };
      }
      return { kind: 'symbol', name: t.value };
    }
    throw new ScsParseError(`Expected identifier or alias, got ${t.kind} ("${t.value}")`, t.line, t.column);
  }

  private parseIdtfCommon(scopeIrId: string): IrRef {
    const t = this.peek();
    if (t.kind === 'ALIAS' || t.kind === 'ID_SYSTEM') return this.parseAtomic(scopeIrId);
    if (t.kind === 'CONTENT') {
      this.advance();
      return { kind: 'link', key: this.sem.nextIrId('link'), data: t.value, isVar: Boolean(t.isVar) };
    }
    if (t.kind === 'LINK') {
      this.advance();
      return { kind: 'link', key: this.sem.nextIrId('link'), data: t.value, isVar: false, url: true };
    }
    if (t.kind === 'CONTOUR_BEGIN') {
      return this.parseContour(scopeIrId, undefined);
    }
    if (t.kind === 'LPAREN') {
      this.advance(); // '('
      const left = this.peek().kind === 'LPAREN' ? this.parseIdtfCommon(scopeIrId) : this.parseAtomic(scopeIrId);
      const conn = this.parseConnector();
      const attrs = this.parseAttrList();
      const right = this.peek().kind === 'LPAREN' ? this.parseIdtfCommon(scopeIrId) : this.parseAtomic(scopeIrId);
      this.expect('RPAREN', 'Expected closing ")" in connector expression');
      return this.sem.emitTriple(scopeIrId, left, conn, right, attrs, this.peek());
    }
    if (t.kind === 'LBRACE' || t.kind === 'LT') {
      return this.parseSetOrVector(scopeIrId, t.kind === 'LT');
    }

    throw new ScsParseError(`Unexpected token ${t.kind} ("${t.value}") in expression`, t.line, t.column);
  }

  /** `{ a; b; c }` (sc-set) and `< a; b; c >` (ordered vector, `rrel_1` + `nrel_basic_sequence`). */
  private parseSetOrVector(scopeIrId: string, isVector: boolean): IrRef {
    this.advance(); // '{' or '<'
    const setName = this.sem.nextIrId('..set');
    this.sem.recordDeclaredType(scopeIrId, setName, ScType.NodeTuple.value);
    const setRef: IrRef = { kind: 'symbol', name: setName };

    let prevArcRef: IrRef | undefined;
    let idx = 0;
    const closeKind: TokenKind = isVector ? 'GT' : 'RBRACE';
    const closeChar = isVector ? '>' : '}';
    if (this.peek().kind === closeKind) {
      const bad = this.peek();
      throw new ScsParseError(
        `Empty "${isVector ? '<>' : '{}'}" expression is not allowed in SCs 0.10`,
        bad.line,
        bad.column,
      );
    }
    while (true) {
      const itemAttrs = this.parseAttrList();
      const itemRef = this.parseIdtfCommon(scopeIrId);
      const arcRef = this.sem.emitTriple(scopeIrId, setRef, '->', itemRef, itemAttrs, this.peek());
      if (this.peek().kind === 'INTERNAL_BEGIN') this.parseInternalSentenceList(scopeIrId, itemRef);

      if (isVector) {
        if (idx === 0) {
          this.sem.emitTriple(scopeIrId, { kind: 'symbol', name: 'rrel_1' }, '->', arcRef, [], this.peek());
        } else if (prevArcRef !== undefined) {
          const seqArc = this.sem.emitTriple(scopeIrId, prevArcRef, '=>', arcRef, [], this.peek());
          this.sem.emitTriple(
            scopeIrId,
            { kind: 'symbol', name: 'nrel_basic_sequence' },
            '->',
            seqArc,
            [],
            this.peek(),
          );
        }
        prevArcRef = arcRef;
      }
      idx++;
      if (this.peek().kind !== 'SEMI') break;
      this.advance();
    }
    this.expect(closeKind, `Expected closing "${closeChar}" in set expression`);
    return setRef;
  }

  private parseIdtfList(scopeIrId: string): IrRef[] {
    const items: IrRef[] = [];
    const first = this.parseIdtfCommon(scopeIrId);
    items.push(first);
    if (this.peek().kind === 'INTERNAL_BEGIN') this.parseInternalSentenceList(scopeIrId, first);

    while (this.peek(0).kind === 'SEMI') {
      const afterSemi = this.peek(1);
      // LL(2): `;` followed by a connector (or `(*` in internal list) starts the next predicate branch for the outer subject!
      if (isConnectorToken(afterSemi) || afterSemi.kind === 'INTERNAL_BEGIN') {
        break;
      }
      this.advance(); // consume ';'
      const item = this.parseIdtfCommon(scopeIrId);
      items.push(item);
      if (this.peek().kind === 'INTERNAL_BEGIN') this.parseInternalSentenceList(scopeIrId, item);
    }
    return items;
  }

  private parseInternalSentence(scopeIrId: string, source: IrRef): void {
    if (this.peek().kind === 'INTERNAL_BEGIN') {
      this.parseInternalSentenceList(scopeIrId, source);
      return;
    }
    const conn = this.parseConnector();
    const attrs = this.parseAttrList();
    const targets = this.parseIdtfList(scopeIrId);
    for (const trg of targets) {
      this.sem.emitTriple(scopeIrId, source, conn, trg, attrs, this.peek());
    }
  }

  private parseInternalSentenceList(scopeIrId: string, source: IrRef): void {
    this.expect('INTERNAL_BEGIN', 'Expected "(*"');
    if (this.peek().kind === 'INTERNAL_END') {
      const endTok = this.peek();
      throw new ScsParseError(
        'Empty internal sentence block "(* *)" is not allowed in SCs 0.10',
        endTok.line,
        endTok.column,
      );
    }
    while (this.peek().kind !== 'INTERNAL_END' && this.peek().kind !== 'EOF') {
      this.parseInternalSentence(scopeIrId, source);
      this.expect('DOUBLE_SEMI', 'Expected ";;" inside "(* ... *)" block');
    }
    this.expect('INTERNAL_END', 'Expected closing "*)"');
  }

  private parseSentenceItem(scopeIrId: string, source: IrRef): void {
    const conn = this.parseConnector();
    const attrs = this.parseAttrList();
    const targets = this.parseIdtfList(scopeIrId);
    for (const trg of targets) {
      this.sem.emitTriple(scopeIrId, source, conn, trg, attrs, this.peek());
    }
  }

  private isContourPredicateStart(): boolean {
    const t = this.peek();
    if (t.kind === 'CONNECTOR' || t.kind === 'GT') return true;
    if (t.kind !== 'LT') return false;
    // Disambiguate vector subject `< a; b > -> c;;` from deprecated `< target;;` contour predicate.
    let nested = 0;
    for (let i = 1; ; i++) {
      const cur = this.peek(i);
      if (cur.kind === 'EOF' || (nested === 0 && (cur.kind === 'CONTOUR_END' || cur.kind === 'DOUBLE_SEMI'))) {
        return true;
      }
      if (
        cur.kind === 'LPAREN' ||
        cur.kind === 'LBRACE' ||
        cur.kind === 'CONTOUR_BEGIN' ||
        cur.kind === 'INTERNAL_BEGIN'
      ) {
        nested++;
      } else if (
        nested > 0 &&
        (cur.kind === 'RPAREN' || cur.kind === 'RBRACE' || cur.kind === 'CONTOUR_END' || cur.kind === 'INTERNAL_END')
      ) {
        nested--;
      } else if (nested === 0 && cur.kind === 'GT') {
        return false;
      }
    }
  }

  private parseContour(parentScopeIrId: string, name?: string): IrRef {
    this.expect('CONTOUR_BEGIN', 'Expected "[*"');
    const contourRef = this.sem.registerContour(parentScopeIrId, name);
    const irId = contourRef.irId;

    while (this.peek().kind !== 'CONTOUR_END' && this.peek().kind !== 'EOF') {
      if (this.isContourPredicateStart()) {
        this.parseSentenceItem(irId, contourRef);
        while (this.peek().kind === 'SEMI') {
          this.advance();
          this.parseSentenceItem(irId, contourRef);
        }
        this.expect('DOUBLE_SEMI', 'Expected ";;" at end of contour predicate');
      } else {
        this.parseSentence(irId);
        this.expect('DOUBLE_SEMI', 'Expected ";;" inside contour');
      }
    }
    this.expect('CONTOUR_END', 'Expected closing "*]"');
    return contourRef;
  }

  private parseSentence(scopeIrId: string): void {
    const t0 = this.peek(0);
    const t1 = this.peek(1);

    // 1. sentence_assign: @alias = idtf_common
    if (t0.kind === 'ALIAS' && t1.kind === 'EQ') {
      const aliasTok = this.advance();
      this.advance(); // '='
      const target = this.parseIdtfCommon(scopeIrId);
      this.sem.setAlias(aliasTok.value, target);
      return;
    }

    // 2. sentence_assign_link / sentence_assign_contour: idtf_system = ...
    if (t0.kind === 'ID_SYSTEM' && t1.kind === 'EQ') {
      const t2 = this.peek(2);
      if (t2.kind === 'CONTENT' || t2.kind === 'LINK') {
        const nameTok = this.advance();
        this.advance(); // '='
        const bodyTok = this.advance();
        this.sem.setNamedLink(nameTok.value, bodyTok.value, Boolean(bodyTok.isVar), bodyTok.kind === 'LINK');
        return;
      }
      if (t2.kind === 'CONTOUR_BEGIN') {
        const nameTok = this.advance();
        this.advance(); // '='
        const contourRef = this.parseContour(scopeIrId, nameTok.value);
        while (this.peek().kind === 'SEMI') {
          this.advance();
          this.parseInternalSentence(scopeIrId, contourRef);
        }
        return;
      }
    }

    // 3. sentence_lvl1: idtf_lvl1 | idtf_lvl1 | idtf_lvl1
    if (this.isLvl1TripleStart()) {
      const src = this.parseIdtfLvl1(scopeIrId);
      this.expect('PIPE');
      const connTok = this.peek();
      const connRef = this.parseIdtfLvl1(scopeIrId);
      const connPrefix = connTok.kind === 'ID_SYSTEM' ? connTok.value : '';
      const connName = connRef.kind === 'symbol' ? connRef.name : undefined;
      const connScType = scsLevel1ConnectorToScType(connPrefix, connName, connTok);
      this.expect('PIPE');
      const dst = this.parseIdtfLvl1(scopeIrId);
      this.sem.emitTriple(scopeIrId, src, '->', dst, [], this.peek(), connScType);
      return;
    }

    // 4. sentence_lvl_common: idtf_common sentence_lvl_4_list_item (';' sentence_lvl_4_list_item)*
    const src = this.parseIdtfCommon(scopeIrId);
    if (this.peek().kind === 'INTERNAL_BEGIN') this.parseInternalSentenceList(scopeIrId, src);
    this.parseSentenceItem(scopeIrId, src);
    while (this.peek().kind === 'SEMI') {
      this.advance();
      this.parseSentenceItem(scopeIrId, src);
    }
  }
}

/** Parses SCs source text into the IR (see `ScsParser`). */
export function parseScs(input: string): ScsIr {
  return new ScsParser(input).parse();
}
