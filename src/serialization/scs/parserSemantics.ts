/*
 * IR accumulator and semantic actions for the SCs 0.10 recursive-descent parser:
 * level-1 connector mapping, ScType declaration merging, deprecated keynode warnings,
 * alias/contour/link tables, and level-4 triple emission.
 */

import { ScType } from '../../core/types.ts';
import { ScsParseError } from './error.ts';
import type { IrAttr, IrContour, IrNamedLink, IrRef, IrTriple, ScsIr } from './ir.ts';
import type { Token } from './lexer.ts';
import {
  isScsIdtfConst,
  mapScsConnectorToPair,
  mapScsKeynodeToScType,
  SCS_DEPRECATED_KEYNODES,
  SCS_NODE_TYPE_KEYNODES,
} from './mapping.ts';

/** Level-1 triples (`a | sc_main_arc | b`) name the connector by keynode + constancy of its id. */
export function scsLevel1ConnectorToScType(prefix: string, name: string | undefined, tok: Token): number {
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

/** Semantic accumulator driven by `ScsParser` to resolve aliases, fold structural keynode declarations, and emit `ScsIr`. */
export class ParserSemantics {
  private readonly warnings: string[] = [];
  private counter = 0;

  private readonly aliases = new Map<string, IrRef>();
  private readonly contours = new Map<string, IrContour>();
  private readonly namedContoursByScope = new Map<string, string>(); // `${scopeIrId}\0${name}` -> irContourId
  private readonly namedContoursAny = new Map<string, string>(); // name -> irContourId
  private readonly namedLinks = new Map<string, IrNamedLink>();
  private readonly namedLinksByScope = new Map<string, IrNamedLink>();
  private readonly declaredTypesByScope = new Map<string, number>(); // `${scopeIrId}\0${name}` -> base ScType bits
  private readonly declaredTypesAny = new Map<string, number>(); // name -> base ScType bits
  private readonly declaredNamesInScope = new Map<string, Set<string>>(); // scopeIrId -> Set<symbolName>
  private readonly linkDeclaredScType = new Map<string, number>(); // linkKey -> combined ScType bits
  private readonly declaredInlineLinks: {
    readonly scopeIrId: string;
    readonly ref: Extract<IrRef, { kind: 'link' }>;
  }[] = [];
  private readonly anonDeclaredScType = new Map<string, number>(); // anonKey -> combined ScType bits
  private readonly declaredAnons: {
    readonly scopeIrId: string;
    readonly ref: Extract<IrRef, { kind: 'anon' }>;
  }[] = [];
  private readonly triples: IrTriple[] = [];

  nextIrId(prefix: string): string {
    return `${prefix}_${++this.counter}`;
  }

  addWarning(message: string): void {
    this.warnings.push(message);
  }

  warnIfDeprecatedKeynode(name: string): void {
    if (Object.hasOwn(SCS_DEPRECATED_KEYNODES, name)) {
      const replacement = SCS_DEPRECATED_KEYNODES[name]!;
      this.warnings.push(`Deprecated keynode "${name}"; use "${replacement}" in OSTIS 0.10`);
    }
  }

  combineDeclaredBits(label: string, existing: number | undefined, next: number): number {
    if (existing === undefined) return next;
    const merged = ScType.from(existing).combine(ScType.from(next));
    if (merged !== null) return merged.value;
    this.warnings.push(
      `${label}: conflicting type declarations 0x${existing.toString(16)} and 0x${next.toString(16)}; kept 0x${existing.toString(16)}`,
    );
    return existing;
  }

  recordDeclaredType(scopeIrId: string, name: string, scTypeBits: number): void {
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

  emitTriple(
    scopeIrId: string,
    rawSrc: IrRef,
    connectorStr: string,
    rawDst: IrRef,
    attrs: readonly IrAttr[],
    errorTok: Token,
    explicitScType?: number,
    asConnectorExpr = false,
  ): IrRef {
    let scType: number;
    let reversed = false;
    if (explicitScType !== undefined) {
      scType = explicitScType;
    } else {
      const mapped = mapScsConnectorToPair(connectorStr);
      if (mapped === undefined) {
        throw new ScsParseError(`Unknown connector "${connectorStr}"`, errorTok.line, errorTok.column);
      }
      if (mapped.warning !== undefined) this.warnings.push(mapped.warning);
      scType = mapped.scType;
      reversed = mapped.reversed;
    }

    const effectiveSrc = reversed ? rawDst : rawSrc;
    const effectiveDst = reversed ? rawSrc : rawDst;

    if (effectiveSrc.kind === 'symbol') {
      this.warnIfDeprecatedKeynode(effectiveSrc.name);
    }

    // Collapse pure node/link type declarations (`sc_node_class -> x;;`, `sc_link -> x;;`, `sc_link_class -> [...]`)
    if (
      scType === ScType.ConstPermPosArc.value &&
      effectiveSrc.kind === 'symbol' &&
      SCS_NODE_TYPE_KEYNODES.has(effectiveSrc.name)
    ) {
      if (asConnectorExpr) {
        throw new ScsParseError(
          `Type declaration arc "${effectiveSrc.name} -> ..." cannot be used as a connector expression "(...)" in SCs 0.10`,
          errorTok.line,
          errorTok.column,
        );
      }
      if (attrs.length > 0) {
        this.warnings.push(
          `Type keynode "${effectiveSrc.name}" with attributed membership arc is rejected by sc-builder`,
        );
      } else {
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
          if (effectiveDst.kind === 'anon') {
            const existing = this.anonDeclaredScType.get(effectiveDst.key);
            const merged = this.combineDeclaredBits(`Anonymous node "${effectiveDst.key}"`, existing, scTypeBits);
            this.anonDeclaredScType.set(effectiveDst.key, merged);
            this.declaredAnons.push({ scopeIrId, ref: effectiveDst });
            return { kind: 'pair', irId: this.nextIrId('decl') };
          }
          if (effectiveDst.kind === 'contour') {
            this.combineDeclaredBits(`Contour "${effectiveDst.irId}"`, ScType.NodeStructure.value, scTypeBits);
            return { kind: 'pair', irId: this.nextIrId('decl') };
          }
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

  registerContour(parentScopeIrId: string, name?: string): Extract<IrRef, { kind: 'contour' }> {
    const irId = this.nextIrId('contour');
    this.contours.set(irId, { irId, parentScopeIrId, ...(name !== undefined ? { name } : {}) });
    if (name !== undefined) {
      this.namedContoursByScope.set(`${parentScopeIrId}\0${name}`, irId);
      if (!this.namedContoursAny.has(name)) this.namedContoursAny.set(name, irId);
    }
    return { kind: 'contour', irId };
  }

  setAlias(alias: string, target: IrRef): void {
    this.aliases.set(alias, target);
  }

  resolveAlias(alias: string, tok: Token): IrRef {
    const target = this.aliases.get(alias);
    if (target === undefined) {
      throw new ScsParseError(`Undefined alias "${alias}"`, tok.line, tok.column);
    }
    return target;
  }

  setNamedLink(scopeIrId: string, name: string, data: string, isVar: boolean, url?: boolean): void {
    const entry: IrNamedLink = { scopeIrId, data, isVar, ...(url ? { url: true } : {}) };
    this.namedLinksByScope.set(`${scopeIrId}\0${name}`, entry);
    this.namedLinks.set(name, entry);
  }

  recordStandaloneInlineLink(scopeIrId: string, ref: Extract<IrRef, { kind: 'link' }>): void {
    this.declaredInlineLinks.push({ scopeIrId, ref });
  }

  toIr(): ScsIr {
    return {
      triples: this.triples,
      contours: this.contours,
      namedContoursByScope: this.namedContoursByScope,
      namedContoursAny: this.namedContoursAny,
      namedLinks: this.namedLinks,
      namedLinksByScope: this.namedLinksByScope,
      declaredTypesByScope: this.declaredTypesByScope,
      declaredTypesAny: this.declaredTypesAny,
      declaredNamesInScope: this.declaredNamesInScope,
      linkDeclaredScType: this.linkDeclaredScType,
      declaredInlineLinks: this.declaredInlineLinks,
      anonDeclaredScType: this.anonDeclaredScType,
      declaredAnons: this.declaredAnons,
      warnings: this.warnings,
    };
  }
}
