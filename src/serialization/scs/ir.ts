/*
 * Intermediate representation between the SCs parser (`parser.ts`) and the document builder
 * (`builder.ts`): what the text says, before any decision about SCg elements is taken.
 */

/** A reference to a node, anonymous node, sc-link, contour or pair that a sentence mentions. */
export type IrRef =
  | { readonly kind: 'symbol'; readonly name: string }
  | { readonly kind: 'anon'; readonly key: string; readonly isVar: boolean }
  | {
      readonly kind: 'link';
      readonly key: string;
      readonly data: string;
      readonly isVar: boolean;
      readonly url?: boolean;
    }
  | { readonly kind: 'contour'; readonly irId: string }
  | { readonly kind: 'pair'; readonly irId: string };

/** Parsed contour (`[* ... *]`) scope record in `ScsIr`. */
export interface IrContour {
  readonly irId: string;
  /** IR id of the enclosing scope (`NO_PARENT` at the top level). */
  readonly parentScopeIrId: string;
  name?: string;
}

/** Parsed attribute prefix (`attr:` constant or `attr::` variable) attached to an `IrTriple`. */
export interface IrAttr {
  readonly name: string;
  /** `::` (variable attribute) vs `:` (constant). */
  readonly isVar: boolean;
}

/** One `src connector dst` with its attribute list, in the scope where it was written. */
export interface IrTriple {
  readonly irId: string;
  readonly scopeIrId: string;
  readonly src: IrRef;
  readonly dst: IrRef;
  readonly scType: number;
  readonly reversed: boolean;
  readonly attrs: readonly IrAttr[];
  readonly refKey: string;
}

/** Parsed named `sc-link` assignment (`id = [...]` or `id = "..."`) in `ScsIr`. */
export interface IrNamedLink {
  readonly scopeIrId: string;
  readonly data: string;
  readonly isVar: boolean;
  readonly url?: boolean;
}

/** Everything the parser extracted from the source text. */
export interface ScsIr {
  readonly triples: readonly IrTriple[];
  readonly contours: ReadonlyMap<string, IrContour>;
  /** `${scopeIrId}\0${name}` → contour IR id, for `name = [* ... *]` assignments. */
  readonly namedContoursByScope: ReadonlyMap<string, string>;
  readonly namedContoursAny: ReadonlyMap<string, string>;
  /** `name = [content];;` assignments (any scope fallback). */
  readonly namedLinks: ReadonlyMap<string, IrNamedLink>;
  /** `${scopeIrId}\0${name}` → `IrNamedLink`, preserving contour scope for named links. */
  readonly namedLinksByScope: ReadonlyMap<string, IrNamedLink>;
  /** Explicit node `ScType` bitmask (without constancy) declared for a name, per scope and globally. */
  readonly declaredTypesByScope: ReadonlyMap<string, number>;
  readonly declaredTypesAny: ReadonlyMap<string, number>;
  readonly declaredNamesInScope: ReadonlyMap<string, ReadonlySet<string>>;
  /** Inline sc-link key → combined `ScType` bitmask declared for that link (`sc_link_class -> [..]`). */
  readonly linkDeclaredScType: ReadonlyMap<string, number>;
  /** Standalone inline link refs seen in pure type declarations (`sc_link_class -> [..]`). */
  readonly declaredInlineLinks: readonly {
    readonly scopeIrId: string;
    readonly ref: Extract<IrRef, { kind: 'link' }>;
  }[];
  /** Anonymous `...` key → combined `ScType` bitmask declared via `<- sc_node_*` / `sc_node_* -> ...`. */
  readonly anonDeclaredScType: ReadonlyMap<string, number>;
  /** Standalone anonymous refs seen in pure type declarations (`sc_node_tuple -> ...;;`). */
  readonly declaredAnons: readonly {
    readonly scopeIrId: string;
    readonly ref: Extract<IrRef, { kind: 'anon' }>;
  }[];
  readonly warnings: readonly string[];
}
