/*
 * Turns the parser IR (`ir.ts`) into an `ScgDocument`: contours parent-first, one SCg node per
 * (scope, name) pair, sc-links with content, every triple and its attribute arcs, and local
 * clones of high-degree attribute / language-tag nodes so the picture stays readable.
 * Coordinates are left for the caller (the SCg auto-layout) to fill in.
 */

import { NO_PARENT, createContour, createDocument, createNode, createPair } from '../../core/document.ts';
import { copyInferredScType, type ScgDocument, type ScgNode } from '../../core/model.ts';
import { SC_TYPE_NODE, ScType, isMembershipArcScType } from '../../core/types.ts';
import { splitSemanticHubAliases } from './builderAliasing.ts';
import {
  DEFAULT_HUB_BUS_THRESHOLD,
  EMPTY_MAIN_IDTF_FOLD_PLAN,
  analyzeFoldableMainIdtfs,
  attachHubBuses,
  type MainIdtfFoldPlan,
} from './builderFolding.ts';
import { ScsParseError } from './error.ts';
import type { IrRef, ScsIr } from './ir.ts';
import { isScsIdtfConst } from './mapping.ts';

/** Semantic folding, hub-bus, and layout-preservation options for `buildDocumentFromIr`. */
export interface BuildOptions {
  /** Clone repeated attribute/tag nodes locally beside their arrows/links. Default: true. */
  readonly cloneHighDegreeAttrs?: boolean;
  /** Fold single-tagged `X => nrel_main_idtf: [Text] (* <- lang_*;; *);;` into `element.mainIdtfs`. Default: true. */
  readonly foldMainIdtf?: boolean;
  /** Create an `ScgBus` for non-link hubs with at least this many outgoing same-scope pairs (`0` disables). Default: 6. */
  readonly hubBusThreshold?: number;
  /** Internal: skip auto-cloning and heuristic hub buses when restoring an explicit layout block. */
  readonly preserveTopologyForLayout?: boolean;
  /** Internal: per-base-key link budget present in `@ostis-studio-layout:v1` to avoid over-folding explicit links. */
  readonly preservedLinkCounts?: ReadonlyMap<string, number>;
  /** Internal: exact node keys present in `@ostis-studio-layout:v1` for named-link budget accounting. */
  readonly layoutNodeKeys?: ReadonlySet<string>;
}

/** Constructed `ScgDocument` and combined parser/builder warnings from `buildDocumentFromIr`. */
export interface BuildResult {
  readonly document: ScgDocument;
  /** Parser warnings plus the builder's own (unresolved pair references). */
  readonly warnings: string[];
}

/** Placeholder polygon for a contour before auto-layout sizes it. */
const CONTOUR_PLACEHOLDER = [
  { x: 0, y: 0 },
  { x: 160, y: 0 },
  { x: 160, y: 100 },
  { x: 0, y: 100 },
];

/** Materializes a parsed `ScsIr` intermediate representation into a full `ScgDocument`. */
export function buildDocumentFromIr(ir: ScsIr, options: BuildOptions = {}): BuildResult {
  return new IrDocumentBuilder(ir, options).build();
}

class IrDocumentBuilder {
  private readonly ir: ScsIr;
  private readonly cloneHighDegreeAttrs: boolean;
  private readonly foldPlan: MainIdtfFoldPlan;
  private readonly hubBusThreshold: number;
  private readonly doc: ScgDocument = createDocument();
  private readonly warnings: string[] = [];
  private readonly contourIdByIrId = new Map<string, string>();
  private readonly sharedNodes = new Map<string, ScgNode>();
  private readonly canonicalNodes = new Map<string, ScgNode>();
  private readonly sharedLinks = new Map<string, ScgNode>();
  private readonly pairIdByIrId = new Map<string, string>();
  private readonly attrCounts = new Map<string, number>();
  private readonly primaryCounts = new Map<string, number>();
  private readonly globalUsageCounts = new Map<string, number>();
  private readonly linkTagCounts = new Map<string, number>();
  private readonly warnedContourTypeConflicts = new Set<string>();

  constructor(ir: ScsIr, options: BuildOptions) {
    this.ir = ir;
    const preserve = Boolean(options.preserveTopologyForLayout);
    this.cloneHighDegreeAttrs = preserve ? false : (options.cloneHighDegreeAttrs ?? true);
    this.foldPlan =
      (options.foldMainIdtf ?? true)
        ? analyzeFoldableMainIdtfs(ir, options.preservedLinkCounts, options.layoutNodeKeys)
        : EMPTY_MAIN_IDTF_FOLD_PLAN;
    this.hubBusThreshold = preserve ? 0 : (options.hubBusThreshold ?? DEFAULT_HUB_BUS_THRESHOLD);
  }

  build(): BuildResult {
    this.createContours();
    this.countUsage();

    // Triples are in declaration-before-use order, but pairs on pairs may need a second pass.
    let pending = [...this.ir.triples];
    let progress = true;
    while (pending.length > 0 && progress) {
      progress = false;
      const nextPending: typeof pending = [];
      for (const t of pending) {
        if (
          (t.src.kind === 'pair' && !this.pairIdByIrId.has(t.src.irId)) ||
          (t.dst.kind === 'pair' && !this.pairIdByIrId.has(t.dst.irId))
        ) {
          nextPending.push(t);
          continue;
        }
        if (this.foldPlan.foldedTagTripleIds.has(t.irId)) {
          progress = true;
          continue;
        }
        const folded = this.foldPlan.foldedMainTriples.get(t.irId);
        if (folded !== undefined) {
          const targetId = this.resolveRef(t.src, t.scopeIrId);
          const targetEl = this.doc.elements.get(targetId);
          if (targetEl?.kind === 'node' || targetEl?.kind === 'contour') {
            targetEl.mainIdtfs[folded.lang] = folded.text;
          }
          progress = true;
          continue;
        }
        this.createTriple(
          t.irId,
          t.scopeIrId,
          t.src,
          t.dst,
          t.scType,
          t.attrs.map((a) => ({ name: a.name, isVar: a.isVar })),
        );
        progress = true;
      }
      pending = nextPending;
    }

    this.ensureDeclaredNodes();
    this.ensureStandaloneLinks();
    if (this.cloneHighDegreeAttrs) {
      splitSemanticHubAliases(this.doc);
    }
    attachHubBuses(this.doc, this.hubBusThreshold);

    if (pending.length > 0) {
      this.warnings.push(`Skipped ${pending.length} unresolved pair references`);
    }
    return { document: this.doc, warnings: [...this.ir.warnings, ...this.warnings] };
  }

  /* ------------------------------------------------------------- contours */

  /** Contours parent-before-child so a child can reference its parent's SCg id. */
  private createContours(): void {
    const created = new Set<string>();
    const all = [...this.ir.contours.values()];
    let progress = true;
    while (created.size < all.length && progress) {
      progress = false;
      for (const c of all) {
        if (created.has(c.irId)) continue;
        if (c.parentScopeIrId !== NO_PARENT && !created.has(c.parentScopeIrId)) continue;
        const parentId =
          c.parentScopeIrId === NO_PARENT ? NO_PARENT : (this.contourIdByIrId.get(c.parentScopeIrId) ?? NO_PARENT);
        const contour = createContour(this.doc, {
          ...(c.name !== undefined ? { systemIdtf: c.name } : {}),
          parentId,
          points: CONTOUR_PLACEHOLDER.map((p) => ({ ...p })),
        });
        this.contourIdByIrId.set(c.irId, contour.id);
        if (c.name !== undefined) {
          this.checkNamedContourDeclaredType(c.parentScopeIrId, c.name);
        }
        created.add(c.irId);
        progress = true;
      }
    }
  }

  private scopeOf(irScopeId: string): string {
    return irScopeId === NO_PARENT ? NO_PARENT : (this.contourIdByIrId.get(irScopeId) ?? NO_PARENT);
  }

  /* ------------------------------------------------------------- usage counts */

  /** Per scope: how often a name is a triple end, an attribute, or a link tag. */
  private countUsage(): void {
    for (const t of this.ir.triples) {
      if (this.foldPlan.foldedMainTriples.has(t.irId) || this.foldPlan.foldedTagTripleIds.has(t.irId)) {
        continue;
      }
      for (const attr of t.attrs) {
        const k = `${t.scopeIrId}\0${attr.name}`;
        this.attrCounts.set(k, (this.attrCounts.get(k) ?? 0) + 1);
        this.globalUsageCounts.set(attr.name, (this.globalUsageCounts.get(attr.name) ?? 0) + 1);
      }
      if (t.src.kind === 'symbol') {
        const k = `${t.scopeIrId}\0${t.src.name}`;
        this.primaryCounts.set(k, (this.primaryCounts.get(k) ?? 0) + 1);
        this.globalUsageCounts.set(t.src.name, (this.globalUsageCounts.get(t.src.name) ?? 0) + 1);
        if (t.dst.kind === 'link' && t.attrs.length === 0 && isMembershipArcScType(t.scType)) {
          this.linkTagCounts.set(k, (this.linkTagCounts.get(k) ?? 0) + 1);
        }
      }
      if (t.dst.kind === 'symbol') {
        const k = `${t.scopeIrId}\0${t.dst.name}`;
        this.primaryCounts.set(k, (this.primaryCounts.get(k) ?? 0) + 1);
        this.globalUsageCounts.set(t.dst.name, (this.globalUsageCounts.get(t.dst.name) ?? 0) + 1);
      }
    }
  }

  /** A language tag (`lang_ru`) is cloned beside every link it marks. */
  private shouldCloneLinkTag(scopeIrId: string, name: string): boolean {
    if (!this.cloneHighDegreeAttrs) return false;
    const k = `${scopeIrId}\0${name}`;
    const primary = this.primaryCounts.get(k) ?? 0;
    return primary > 1 && (this.linkTagCounts.get(k) ?? 0) === primary;
  }

  /** An edge attribute node used twice or more (and never as a primary end) is cloned per arc. */
  private shouldCloneAttr(scopeIrId: string, name: string): boolean {
    if (!this.cloneHighDegreeAttrs) return false;
    const k = `${scopeIrId}\0${name}`;
    const attrs = this.attrCounts.get(k) ?? 0;
    const primary = this.primaryCounts.get(k) ?? 0;
    return attrs > 0 && (primary === 0 || attrs >= 2);
  }

  /* ---------------------------------------------------------------- nodes */

  private checkNamedContourDeclaredType(scopeIrId: string, name: string): void {
    const declared = this.ir.declaredTypesByScope.get(`${scopeIrId}\0${name}`) ?? this.ir.declaredTypesAny.get(name);
    if (declared === undefined) return;
    if (ScType.NodeStructure.combine(ScType.from(declared)) !== null) return;
    const warnKey = `${name}\0${declared}`;
    if (this.warnedContourTypeConflicts.has(warnKey)) return;
    this.warnedContourTypeConflicts.add(warnKey);
    this.warnings.push(
      `Contour "${name}": declared type 0x${declared.toString(16)} is incompatible with sc_node_structure; kept sc_node_structure`,
    );
  }

  private nodeTypeForSymbol(scopeIrId: string, name: string): { scType: number; inferredScType?: number } {
    const constBit = isScsIdtfConst(name) ? ScType.Const.value : ScType.Var.value;
    if (this.ir.namedContoursAny.has(name)) {
      this.checkNamedContourDeclaredType(scopeIrId, name);
      return { scType: ScType.ConstNodeStructure.value };
    }
    const declared = this.ir.declaredTypesByScope.get(`${scopeIrId}\0${name}`) ?? this.ir.declaredTypesAny.get(name);
    if (declared !== undefined) {
      return { scType: declared | constBit };
    }

    const baseType = SC_TYPE_NODE | constBit;
    const inferredBit =
      name.startsWith('nrel_') || name.startsWith('_nrel_')
        ? ScType.NodeNonRole.value
        : name.startsWith('rrel_') || name.startsWith('_rrel_')
          ? ScType.NodeRole.value
          : name.startsWith('concept_') || name.startsWith('_concept_')
            ? ScType.NodeClass.value
            : undefined;
    if (inferredBit === undefined) {
      return { scType: baseType };
    }
    return { scType: baseType, inferredScType: inferredBit | constBit };
  }

  private getOrCreateSymbolNode(scopeIrId: string, name: string, forceFresh = false): ScgNode {
    const key = `${scopeIrId}\0${name}`;
    const canonical = this.canonicalNodes.get(key);
    if (!forceFresh) {
      const existing = this.sharedNodes.get(key) ?? canonical;
      if (existing !== undefined) {
        this.sharedNodes.set(key, existing);
        return existing;
      }
    }
    const linkInfo = this.ir.namedLinksByScope.get(key) ?? this.ir.namedLinks.get(name);
    const declared = this.ir.declaredTypesByScope.get(key) ?? this.ir.declaredTypesAny.get(name);

    let scType: number;
    let inferredScType: number | undefined;
    if (linkInfo !== undefined) {
      const constBit = linkInfo.url || !linkInfo.isVar ? ScType.Const.value : ScType.Var.value;
      const mergedLink = ScType.from(declared ?? ScType.NodeLink.value).combine(ScType.NodeLink);
      if (declared !== undefined && mergedLink === null) {
        this.warnings.push(
          `Named link "${name}": declared type 0x${declared.toString(16)} is incompatible with sc-link`,
        );
      }
      scType = (mergedLink ?? ScType.NodeLink).value | constBit;
    } else {
      const resolvedType = this.nodeTypeForSymbol(scopeIrId, name);
      scType = resolvedType.scType;
      inferredScType = resolvedType.inferredScType;
    }

    const node = createNode(this.doc, {
      scType,
      ...copyInferredScType({ inferredScType }),
      ...(forceFresh && canonical !== undefined ? { visualAliasOfId: canonical.id } : {}),
      systemIdtf: name,
      parentId: this.scopeOf(scopeIrId),
      ...(linkInfo !== undefined
        ? {
            content: linkInfo.url
              ? { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: linkInfo.data }
              : { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: linkInfo.data },
          }
        : {}),
    });
    if (canonical === undefined) this.canonicalNodes.set(key, node);
    if (!forceFresh) this.sharedNodes.set(key, node);
    return node;
  }

  /** The SCg element id an IR reference points to, creating nodes/links on first use. */
  private resolveRef(ref: IrRef, scopeIrId: string, partnerRef?: IrRef): string {
    switch (ref.kind) {
      case 'contour':
        return this.contourIdByIrId.get(ref.irId)!;
      case 'pair': {
        const pairId = this.pairIdByIrId.get(ref.irId);
        if (pairId === undefined) {
          throw new ScsParseError('Referenced pair has not been resolved in scope', 1, 1);
        }
        return pairId;
      }
      case 'anon': {
        const existing = this.sharedNodes.get(ref.key);
        if (existing !== undefined) return existing.id;
        const constBit = ref.isVar ? ScType.Var.value : ScType.Const.value;
        const declared = this.ir.anonDeclaredScType.get(ref.key);
        const node = createNode(this.doc, {
          scType: (declared ?? SC_TYPE_NODE) | constBit,
          parentId: this.scopeOf(scopeIrId),
        });
        this.sharedNodes.set(ref.key, node);
        return node.id;
      }
      case 'link': {
        const existing = this.sharedLinks.get(ref.key);
        if (existing !== undefined) return existing.id;
        const baseLinkType = this.ir.linkDeclaredScType.get(ref.key) ?? ScType.NodeLink.value;
        const constBit = ref.url || !ref.isVar ? ScType.Const.value : ScType.Var.value;
        const node = createNode(this.doc, {
          scType: baseLinkType | constBit,
          parentId: this.scopeOf(scopeIrId),
          content: ref.url
            ? { kind: 'url', mimeType: 'text/uri-list', fileName: '', visible: true, data: ref.data }
            : { kind: 'string', mimeType: 'text/plain', fileName: '', visible: true, data: ref.data },
        });
        this.sharedLinks.set(ref.key, node);
        return node.id;
      }
      case 'symbol': {
        // Resolve directly to an ScgContour when that contour is either the enclosing scope itself
        // or a direct child of this scope. Cross-scope references to a sibling/ancestor contour
        // become local `sc_node_structure` proxy nodes inside `scopeIrId`.
        if (this.ir.contours.get(scopeIrId)?.name === ref.name) {
          return this.contourIdByIrId.get(scopeIrId)!;
        }
        const localContourIrId = this.ir.namedContoursByScope.get(`${scopeIrId}\0${ref.name}`);
        if (localContourIrId !== undefined && localContourIrId !== scopeIrId) {
          return this.contourIdByIrId.get(localContourIrId)!;
        }
        const cloneAsTag = partnerRef?.kind === 'link' && this.shouldCloneLinkTag(scopeIrId, ref.name);
        return this.getOrCreateSymbolNode(scopeIrId, ref.name, cloneAsTag).id;
      }
    }
  }

  /* --------------------------------------------------------------- triples */

  private createTriple(
    irId: string,
    scopeIrId: string,
    src: IrRef,
    dst: IrRef,
    scType: number,
    attrs: readonly { name: string; isVar: boolean }[],
  ): void {
    const beginId = this.resolveRef(src, scopeIrId, dst);
    const endId = this.resolveRef(dst, scopeIrId, src);
    const pair = createPair(this.doc, { scType, beginId, endId, parentId: this.scopeOf(scopeIrId) });
    this.pairIdByIrId.set(irId, pair.id);

    for (const attr of attrs) {
      const attrNode = this.getOrCreateSymbolNode(scopeIrId, attr.name, this.shouldCloneAttr(scopeIrId, attr.name));
      createPair(this.doc, {
        scType: attr.isVar ? ScType.VarPermPosArc.value : ScType.ConstPermPosArc.value,
        beginId: attrNode.id,
        endId: pair.id,
        endDot: 0.5,
        parentId: this.scopeOf(scopeIrId),
      });
    }
  }

  /* ------------------------------------------------------ isolated nodes */

  /** Nodes that were only declared (`sc_node_* -> name;;`, `prefix#name`) still need to exist. */
  private ensureDeclaredNodes(): void {
    for (const [scopeIrId, names] of this.ir.declaredNamesInScope) {
      for (const name of names) {
        if (this.ir.namedContoursByScope.has(`${scopeIrId}\0${name}`) || this.ir.namedContoursAny.has(name)) continue;
        if (this.shouldCloneAttr(scopeIrId, name) || this.shouldCloneLinkTag(scopeIrId, name)) continue;
        if (this.foldPlan.foldedServiceNames.has(name) && (this.globalUsageCounts.get(name) ?? 0) === 0) {
          continue;
        }
        this.getOrCreateSymbolNode(scopeIrId, name, false);
      }
    }
  }

  /** A standalone `name = [content];;` or `sc_link_class -> [content];;` creates its link node even without triples. */
  private ensureStandaloneLinks(): void {
    for (const [scopeKey, link] of this.ir.namedLinksByScope) {
      if (!this.sharedNodes.has(scopeKey)) {
        const sepIdx = scopeKey.indexOf('\0');
        const name = sepIdx >= 0 ? scopeKey.slice(sepIdx + 1) : scopeKey;
        this.getOrCreateSymbolNode(link.scopeIrId, name, false);
      }
    }
    for (const entry of this.ir.declaredInlineLinks) {
      if (!this.sharedLinks.has(entry.ref.key)) {
        this.resolveRef(entry.ref, entry.scopeIrId);
      }
    }
    for (const entry of this.ir.declaredAnons) {
      if (!this.sharedNodes.has(entry.ref.key)) {
        this.resolveRef(entry.ref, entry.scopeIrId);
      }
    }
  }
}
