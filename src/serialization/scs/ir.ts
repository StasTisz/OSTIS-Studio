/*
 * Intermediate representation between the SCs parser (`parser.ts`) and the document builder
 * (`builder.ts`): what the text says, before any decision about SCg elements is taken.
 */

import type { NodeStruct, PairTypeAlias } from '../../core/types.ts';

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

export interface IrContour {
  readonly irId: string;
  /** IR id of the enclosing scope (`NO_PARENT` at the top level). */
  readonly parentScopeIrId: string;
  name?: string;
}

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
  readonly type: PairTypeAlias;
  readonly reversed: boolean;
  readonly attrs: readonly IrAttr[];
  readonly refKey: string;
}

export interface IrNamedLink {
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
  /** `name = [content];;` assignments. */
  readonly namedLinks: ReadonlyMap<string, IrNamedLink>;
  /** Node type declared for a name, per scope and globally (first declaration wins). */
  readonly declaredTypesByScope: ReadonlyMap<string, NodeStruct>;
  readonly declaredTypesAny: ReadonlyMap<string, NodeStruct>;
  readonly declaredNamesInScope: ReadonlyMap<string, ReadonlySet<string>>;
  /** sc-link key → node type declared for that link (`sc_link_class -> [..]`). */
  readonly linkDeclaredStruct: ReadonlyMap<string, NodeStruct>;
  readonly warnings: readonly string[];
}
