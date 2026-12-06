/*
 * Recursive-descent parser for SCs 0.10 (`standards/scs-grammar/scs.g4`) over the token stream
 * from `lexer.ts`, producing the IR in `ir.ts`. The grammar rules it implements:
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
import type { IrAttr, IrContour, IrRef, IrTriple, ScsIr } from './ir.ts';
import type { Token, TokenKind } from './lexer.ts';
import { tokenizeScs } from './lexer.ts';
import {
  isScsIdtfConst,
  mapScsConnectorToPair,
  mapScsKeynodeToScType,
  SCS_DEPRECATED_KEYNODES,
  SCS_NODE_TYPE_KEYNODES,
  SCS_RESERVED_KEYNODES,
} from './mapping.ts';

/** Level-1 triples (`a | sc_main_arc | b`) name the connector by keynode + constancy of its id. */
function scsLevel1ConnectorToScType(prefix: string, name: string | undefined, tok: Token): number {
  const isVar = name !== undefined && !isScsIdtfConst(name);
  switch (prefix) {
    case 'sc_common_edge':
    case 'sc_edge':
    case 'sc_edge_ucommon':
      return isVar ? ScType.VarCommonEdge.value : ScType.ConstCommonEdge.value;
    case 'sc_common_arc':
    case 'sc_arc_common':
    case 'sc_edge_dcommon':
      return isVar ? ScType.VarCommonArc.value : ScType.ConstCommonArc.value;
    case 'sc_membership_arc':
    case 'sc_arc_access':
    case 'sc_edge_access':
      return isVar ? ScType.VarMembershipArc.value : ScType.ConstMembershipArc.value;
    case 'sc_main_arc':
    case 'sc_arc_main':
    case 'sc_edge_main':
      return isVar ? ScType.VarPermPosArc.value : ScType.ConstPermPosArc.value;
    default:
      throw new ScsParseError(`Expected level-1 connector type prefix, got "${prefix}"`, tok.line, tok.column);
  }
}

export function isConnectorToken(t: Token): boolean {
  return t.kind === 'CONNECTOR' || t.kind === 'LT' || t.kind === 'GT';
}

export class ScsParser {
  private readonly tokens: readonly Token[];
  private readonly warnings: string[] = [];
  private cursor = 0;
  private counter = 0;

  private readonly aliases = new Map<string, IrRef>();
  private readonly contours = new Map<string, IrContour>();
  private readonly namedContoursByScope = new Map<string, string>(); // `${scopeIrId}\0${name}` -> irContourId
  private readonly namedContoursAny = new Map<string, string>(); // name -> irContourId
  private readonly namedLinks = new Map<string, { data: string; isVar: boolean; url?: boolean }>();
  private readonly declaredTypesByScope = new Map<string, number>(); // `${scopeIrId}\0${name}` -> base ScType bits
  private readonly declaredTypesAny = new Map<string, number>(); // name -> base ScType bits
  private readonly declaredNamesInScope = new Map<string, Set<string>>(); // scopeIrId -> Set<symbolName>
  private readonly linkDeclaredScType = new Map<string, number>(); // linkKey -> combined ScType bits
  private readonly declaredInlineLinks: {
    readonly scopeIrId: string;
    readonly ref: Extract<IrRef, { kind: 'link' }>;
  }[] = [];
  private readonly triples: IrTriple[] = [];

  constructor(input: string) {
    this.tokens = tokenizeScs(input);
  }

  parse(): ScsIr {
    while (this.peek().kind !== 'EOF') {
      this.parseSentence(NO_PARENT);
      this.expect('DOUBLE_SEMI', 'Expected ";;" at end of SCs sentence');
    }
    return {
      triples: this.triples,
      contours: this.contours,
      namedContoursByScope: this.namedContoursByScope,
      namedContoursAny: this.namedContoursAny,
      namedLinks: this.namedLinks,
      declaredTypesByScope: this.declaredTypesByScope,
      declaredTypesAny: this.declaredTypesAny,
      declaredNamesInScope: this.declaredNamesInScope,
      linkDeclaredScType: this.linkDeclaredScType,
      declaredInlineLinks: this.declaredInlineLinks,
      warnings: this.warnings,
    };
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

  private nextIrId(prefix: string): string {
    return `${prefix}_${++this.counter}`;
  }

  /* ------------------------------------------------------ semantic actions */

  private combineDeclaredBits(label: string, existing: number | undefined, next: number): number {
    if (existing === undefined) return next;
    const merged = ScType.from(existing).combine(ScType.from(next));
    if (merged !== null) return merged.value;
    this.warnings.push(
      `${label}: conflicting type declarations 0x${existing.toString(16)} and 0x${next.toString(16)}; kept 0x${existing.toString(16)}`,
    );
    return existing;
  }

  private recordDeclaredType(scopeIrId: string, name: string, scTypeBits: number): void {
    const scopeKey = `${scopeIrId}\0${name}`;
    let warned = false;
    const merge = (existing: number | undefined): number => {
      if (existing === undefined) return scTypeBits;
      const merged = ScType.from(existing).combine(ScType.from(scTypeBits));
      if (merged !== null) return merged.value;
      if (!warned) {
        warned = true;
        this.warnings.push(
          `Node "${name}": conflicting type declarations 0x${existing.toString(16)} and 0x${scTypeBits.toString(16)}; kept 0x${existing.toString(16)}`,
        );
      }
      return existing;
    };
    this.declaredTypesByScope.set(scopeKey, merge(this.declaredTypesByScope.get(scopeKey)));
    this.declaredTypesAny.set(name, merge(this.declaredTypesAny.get(name)));
    let set = this.declaredNamesInScope.get(scopeIrId);
    if (set === undefined) {
      set = new Set();
      this.declaredNamesInScope.set(scopeIrId, set);
    }
    set.add(name);
  }

  private emitTriple(
    scopeIrId: string,
    rawSrc: IrRef,
    connectorStr: string,
    rawDst: IrRef,
    attrs: readonly IrAttr[],
    explicitScType?: number,
  ): IrRef {
    let scType: number;
    let reversed = false;
    if (explicitScType !== undefined) {
      scType = explicitScType;
    } else {
      const mapped = mapScsConnectorToPair(connectorStr);
      if (mapped === undefined) {
        throw new ScsParseError(`Unknown connector "${connectorStr}"`, this.peek().line, this.peek().column);
      }
      if (mapped.warning !== undefined) this.warnings.push(mapped.warning);
      scType = mapped.scType;
      reversed = mapped.reversed;
    }

    const effectiveSrc = reversed ? rawDst : rawSrc;
    const effectiveDst = reversed ? rawSrc : rawDst;

    if (effectiveSrc.kind === 'symbol' && Object.hasOwn(SCS_DEPRECATED_KEYNODES, effectiveSrc.name)) {
      const replacement = SCS_DEPRECATED_KEYNODES[effectiveSrc.name]!;
      this.warnings.push(`Deprecated keynode "${effectiveSrc.name}"; use "${replacement}" in OSTIS 0.10`);
    }

    // Collapse pure node/link type declarations (`sc_node_class -> x;;`, `sc_link -> x;;`, `sc_link_class -> [...]`)
    if (
      attrs.length === 0 &&
      scType === ScType.ConstPermPosArc.value &&
      effectiveSrc.kind === 'symbol' &&
      SCS_NODE_TYPE_KEYNODES.has(effectiveSrc.name)
    ) {
      const scTypeBits = mapScsKeynodeToScType(effectiveSrc.name);
      if (scTypeBits !== undefined) {
        if (effectiveDst.kind === 'symbol') {
          this.recordDeclaredType(scopeIrId, effectiveDst.name, scTypeBits);
          return { kind: 'pair', irId: this.nextIrId('decl') };
        }
        if (effectiveDst.kind === 'link') {
          const baseLink = this.linkDeclaredScType.get(effectiveDst.key) ?? ScType.NodeLink.value;
          const merged = this.combineDeclaredBits(`Link "${effectiveDst.key}"`, baseLink, scTypeBits);
          this.linkDeclaredScType.set(effectiveDst.key, merged);
          this.declaredInlineLinks.push({ scopeIrId, ref: effectiveDst });
          return { kind: 'pair', irId: this.nextIrId('decl') };
        }
      }
    }

    const irId = this.nextIrId('pair');
    this.triples.push({
      irId,
      scopeIrId,
      src: effectiveSrc,
      dst: effectiveDst,
      scType,
      reversed,
      attrs,
      refKey: irId,
    });
    return { kind: 'pair', irId };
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
      return { kind: 'link', key: this.nextIrId('link'), data: t.value, isVar: Boolean(t.isVar) };
    }
    if (t.kind === 'LINK') {
      this.advance();
      return { kind: 'link', key: this.nextIrId('link'), data: t.value, isVar: false, url: true };
    }
    if (t.kind === 'ID_SYSTEM') {
      const prefix = this.advance();
      if (!SCS_RESERVED_KEYNODES.has(prefix.value)) {
        throw new ScsParseError(`Unknown level-1 type prefix "${prefix.value}"`, prefix.line, prefix.column);
      }
      if (Object.hasOwn(SCS_DEPRECATED_KEYNODES, prefix.value)) {
        const replacement = SCS_DEPRECATED_KEYNODES[prefix.value]!;
        this.warnings.push(`Deprecated keynode "${prefix.value}"; use "${replacement}" in OSTIS 0.10`);
      }
      this.expect('HASH', `Expected '#' after level-1 type prefix "${prefix.value}"`);
      const nameTok = this.expect('ID_SYSTEM', 'Expected system identifier after "#"');
      const scTypeBits = mapScsKeynodeToScType(prefix.value);
      if (scTypeBits !== undefined) this.recordDeclaredType(scopeIrId, nameTok.value, scTypeBits);
      return { kind: 'symbol', name: nameTok.value };
    }
    throw new ScsParseError(`Expected level-1 identifier, got ${t.kind}`, t.line, t.column);
  }

  private parseAtomic(_scopeIrId: string): IrRef {
    const t = this.peek();
    if (t.kind === 'ALIAS') {
      this.advance();
      const target = this.aliases.get(t.value);
      if (target === undefined) {
        throw new ScsParseError(`Undefined alias "${t.value}"`, t.line, t.column);
      }
      return target;
    }
    if (t.kind === 'ID_SYSTEM') {
      this.advance();
      if (t.value === '...') {
        return { kind: 'anon', key: this.nextIrId('anon'), isVar: false };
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
      return { kind: 'link', key: this.nextIrId('link'), data: t.value, isVar: Boolean(t.isVar) };
    }
    if (t.kind === 'LINK') {
      this.advance();
      return { kind: 'link', key: this.nextIrId('link'), data: t.value, isVar: false, url: true };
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
      return this.emitTriple(scopeIrId, left, conn, right, attrs);
    }
    if (t.kind === 'LBRACE' || t.kind === 'LT') {
      return this.parseSetOrVector(scopeIrId, t.kind === 'LT');
    }

    throw new ScsParseError(`Unexpected token ${t.kind} ("${t.value}") in expression`, t.line, t.column);
  }

  /** `{ a; b; c }` (sc-set) and `< a; b; c >` (ordered vector, `rrel_1` + `nrel_basic_sequence`). */
  private parseSetOrVector(scopeIrId: string, isVector: boolean): IrRef {
    this.advance(); // '{' or '<'
    const setName = this.nextIrId('..set');
    this.recordDeclaredType(scopeIrId, setName, ScType.NodeTuple.value);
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
      const arcRef = this.emitTriple(scopeIrId, setRef, '->', itemRef, itemAttrs);
      if (this.peek().kind === 'INTERNAL_BEGIN') this.parseInternalSentenceList(scopeIrId, itemRef);

      if (isVector) {
        if (idx === 0) {
          this.emitTriple(scopeIrId, { kind: 'symbol', name: 'rrel_1' }, '->', arcRef, []);
        } else if (prevArcRef !== undefined) {
          const seqArc = this.emitTriple(scopeIrId, prevArcRef, '=>', arcRef, []);
          this.emitTriple(scopeIrId, { kind: 'symbol', name: 'nrel_basic_sequence' }, '->', seqArc, []);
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
      this.emitTriple(scopeIrId, source, conn, trg, attrs);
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
      this.emitTriple(scopeIrId, source, conn, trg, attrs);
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
    const irId = this.nextIrId('contour');
    this.contours.set(irId, { irId, parentScopeIrId, ...(name !== undefined ? { name } : {}) });
    if (name !== undefined) {
      this.namedContoursByScope.set(`${parentScopeIrId}\0${name}`, irId);
      if (!this.namedContoursAny.has(name)) this.namedContoursAny.set(name, irId);
    }
    const contourRef: IrRef = { kind: 'contour', irId };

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
      this.aliases.set(aliasTok.value, target);
      return;
    }

    // 2. sentence_assign_link / sentence_assign_contour: idtf_system = ...
    if (t0.kind === 'ID_SYSTEM' && t1.kind === 'EQ') {
      const t2 = this.peek(2);
      if (t2.kind === 'CONTENT' || t2.kind === 'LINK') {
        const nameTok = this.advance();
        this.advance(); // '='
        const bodyTok = this.advance();
        this.namedLinks.set(nameTok.value, {
          data: bodyTok.value,
          isVar: Boolean(bodyTok.isVar),
          ...(bodyTok.kind === 'LINK' ? { url: true } : {}),
        });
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
      this.emitTriple(scopeIrId, src, '->', dst, [], connScType);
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
