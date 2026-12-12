/*
 * Optional OSTIS 0.10 / MOIS standard keynode normalization for legacy GWF exports.
 * Maps canonical Russian/English standard concept labels (`основной sc-идентификатор*`,
 * `Русский язык`, `разбиение*`, etc.) to their upstream system identifiers and extracts
 * explicitly drawn `nrel_main_idtf` arcs so synonymous visual representations merge cleanly.
 */

import { ScType, decomposeNodeScType, type ScNodeSemantic } from '../../core/types.ts';
import { hasLegacyTypeHint, type ScgDocument, type ScgNode } from '../../core/model.ts';

interface StandardKeynodeEntry {
  readonly scsId: string;
  readonly semantic: Exclude<ScNodeSemantic, 'general' | 'tuple' | 'superclass' | 'material'>;
}

function normalizeStandardLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

const STANDARD_KEYNODE_ENTRIES: ReadonlyMap<string, StandardKeynodeEntry> = new Map<string, StandardKeynodeEntry>([
  // Languages
  ['русский язык', { scsId: 'lang_ru', semantic: 'class' }],
  ['russian language', { scsId: 'lang_ru', semantic: 'class' }],
  ['английский язык', { scsId: 'lang_en', semantic: 'class' }],
  ['english language', { scsId: 'lang_en', semantic: 'class' }],

  // Identifiers & explanations
  ['основной sc-идентификатор*', { scsId: 'nrel_main_idtf', semantic: 'non_role' }],
  ['основной идентификатор*', { scsId: 'nrel_main_idtf', semantic: 'non_role' }],
  ['sc-идентификатор*', { scsId: 'nrel_idtf', semantic: 'non_role' }],
  ['идентификатор*', { scsId: 'nrel_idtf', semantic: 'non_role' }],
  ['системный sc-идентификатор*', { scsId: 'nrel_system_identifier', semantic: 'non_role' }],
  ['системный идентификатор*', { scsId: 'nrel_system_identifier', semantic: 'non_role' }],
  ["ключевой sc-элемент'", { scsId: 'rrel_key_sc_element', semantic: 'role' }],
  ['трансляция sc-текста*', { scsId: 'nrel_sc_text_translation', semantic: 'non_role' }],
  ['используемые константы*', { scsId: 'nrel_using_constants', semantic: 'non_role' }],
  ["пример'", { scsId: 'rrel_example', semantic: 'role' }],
  ['определение', { scsId: 'definition', semantic: 'class' }],
  ['утверждение', { scsId: 'statement', semantic: 'class' }],

  // Set theory & relations
  ['включение*', { scsId: 'nrel_inclusion', semantic: 'non_role' }],
  ['строгое включение*', { scsId: 'nrel_strict_inclusion', semantic: 'non_role' }],
  ['разбиение*', { scsId: 'nrel_subdividing', semantic: 'non_role' }],
  ['объединение*', { scsId: 'nrel_combination', semantic: 'non_role' }],
  ['пересечение*', { scsId: 'nrel_intersection', semantic: 'non_role' }],
  ['первый домен*', { scsId: 'nrel_first_domain', semantic: 'non_role' }],
  ['второй домен*', { scsId: 'nrel_second_domain', semantic: 'non_role' }],
  ['область определения*', { scsId: 'nrel_definitional_domain', semantic: 'non_role' }],
  ['однозначное соответствие*', { scsId: 'nrel_functional_mapping', semantic: 'non_role' }],
  ['отношение', { scsId: 'relation', semantic: 'class' }],
  ['бинарное отношение', { scsId: 'binary_relation', semantic: 'class' }],
  ['ориентированное отношение', { scsId: 'oriented_relation', semantic: 'class' }],
  ['транзитивное бинарное отношение', { scsId: 'transitive_relation', semantic: 'class' }],
  ['транзитивное отношение', { scsId: 'transitive_relation', semantic: 'class' }],
  ['антитранзитивное бинарное отношение', { scsId: 'antitransitive_relation', semantic: 'class' }],
  ['антитранзитивное отношение', { scsId: 'antitransitive_relation', semantic: 'class' }],
  ['симметричное бинарное отношение', { scsId: 'symmetric_relation', semantic: 'class' }],
  ['симметричное отношение', { scsId: 'symmetric_relation', semantic: 'class' }],
  ['асимметричное бинарное отношение', { scsId: 'asymmetric_relation', semantic: 'class' }],
  ['асимметричное отношение', { scsId: 'asymmetric_relation', semantic: 'class' }],
  ['рефлексивное бинарное отношение', { scsId: 'reflexive_relation', semantic: 'class' }],
  ['рефлексивное отношение', { scsId: 'reflexive_relation', semantic: 'class' }],
  ['антирефлексивное бинарное отношение', { scsId: 'antireflexive_relation', semantic: 'class' }],
  ['антирефлексивное отношение', { scsId: 'antireflexive_relation', semantic: 'class' }],

  // Subject domains & ontologies (verified in ostis-ai/ostis-standard)
  ['предметная область', { scsId: 'subject_domain', semantic: 'class' }],
  ['онтология*', { scsId: 'nrel_ontology', semantic: 'non_role' }],
  ['частная предметная область*', { scsId: 'nrel_private_subject_domain', semantic: 'non_role' }],
  ['структурная спецификация', { scsId: 'structural_specification', semantic: 'class' }],
  ['теоретико-множественная онтология', { scsId: 'theoretic_set_ontology', semantic: 'class' }],
  ["максимальный класс объектов исследования'", { scsId: 'rrel_maximum_studied_object_class', semantic: 'role' }],
  ["максимальный класс исследуемых объектов'", { scsId: 'rrel_maximum_studied_object_class', semantic: 'role' }],
  ["немаксимальный класс объектов исследования'", { scsId: 'rrel_not_maximum_studied_object_class', semantic: 'role' }],
  ["немаксимальный класс исследуемых объектов'", { scsId: 'rrel_not_maximum_studied_object_class', semantic: 'role' }],
  ["исследуемое отношение'", { scsId: 'rrel_explored_relation', semantic: 'role' }],
]);

/** Unique sorted system identifiers backed by `ostis-ai/ostis-standard`. */
export const STANDARD_KEYNODE_SYSTEM_IDS: readonly string[] = [
  ...new Set([...STANDARD_KEYNODE_ENTRIES.values()].map((entry) => entry.scsId)),
].sort((a, b) => a.localeCompare(b));

/** Matches a constant anonymous node's `lang_ru`/`lang_en` main identifier against canonical `ostis-standard` keynodes. */
export function lookupStandardKeynode(
  node: Pick<ScgNode, 'scType' | 'systemIdtf' | 'mainIdtfs' | 'content'>,
): string | undefined {
  if (node.content.kind !== 'empty' || node.systemIdtf !== '' || !ScType.from(node.scType).isConst()) {
    return undefined;
  }
  const semantic = decomposeNodeScType(node.scType).semantic;
  for (const lang of ['lang_ru', 'lang_en'] as const) {
    const raw = Object.hasOwn(node.mainIdtfs, lang) ? node.mainIdtfs[lang] : undefined;
    if (raw === undefined || raw.length === 0) continue;
    const entry = STANDARD_KEYNODE_ENTRIES.get(normalizeStandardLabel(raw));
    if (entry !== undefined && (semantic === 'general' || semantic === entry.semantic)) {
      return entry.scsId;
    }
  }
  return undefined;
}

/** Builds a map from node ID to canonical `ostis-standard` keynode system ID across `doc`. */
export function collectMappedStandardKeynodes(doc: ScgDocument): Map<string, string> {
  const mapped = new Map<string, string>();
  for (const el of doc.elements.values()) {
    if (el.kind !== 'node') continue;
    const keynode = lookupStandardKeynode(el);
    if (keynode !== undefined) mapped.set(el.id, keynode);
  }
  return mapped;
}

function resolveEndpointNode(doc: ScgDocument, id: string): ScgNode | undefined {
  const el = doc.elements.get(id);
  if (el === undefined) return undefined;
  if (el.kind === 'bus') {
    const owner = doc.elements.get(el.ownerId);
    return owner?.kind === 'node' ? owner : undefined;
  }
  return el.kind === 'node' ? el : undefined;
}

/**
 * Finds `S => nrel_main_idtf: [text]` (optionally `(* <- lang_*;; *)`) drawn explicitly in a
 * document so anonymous GWF nodes identified only by a drawn relation arc merge cleanly with
 * GWF nodes carrying the same identifier in `idtf`.
 */
export function collectDrawnMainIdtfs(
  doc: ScgDocument,
  mappedKeynodes: ReadonlyMap<string, string>,
): Map<string, Record<string, string>> {
  const mainIdtfPairIds = new Set<string>();
  const langByLinkId = new Map<string, string>();

  for (const el of doc.elements.values()) {
    if (el.kind !== 'pair' || el.scType !== ScType.ConstPermPosArc.value || hasLegacyTypeHint(el)) continue;
    const srcNode = resolveEndpointNode(doc, el.beginId);
    if (srcNode === undefined) continue;
    const srcKey = srcNode.systemIdtf !== '' ? srcNode.systemIdtf : mappedKeynodes.get(srcNode.id);
    if (srcKey === undefined) continue;

    const dst = doc.elements.get(el.endId);
    if (srcKey === 'nrel_main_idtf' && dst?.kind === 'pair') {
      mainIdtfPairIds.add(dst.id);
    } else if (srcKey.startsWith('lang_') && dst?.kind === 'node' && dst.content.kind !== 'empty') {
      if (!langByLinkId.has(dst.id)) langByLinkId.set(dst.id, srcKey);
    }
  }

  const drawn = new Map<string, Record<string, string>>();
  for (const pairId of mainIdtfPairIds) {
    const pair = doc.elements.get(pairId);
    if (pair?.kind !== 'pair' || pair.scType !== ScType.ConstCommonArc.value) continue;

    const subj = resolveEndpointNode(doc, pair.beginId);
    const link = resolveEndpointNode(doc, pair.endId);
    if (subj === undefined || link === undefined) continue;
    if (subj.content.kind !== 'empty' || subj.systemIdtf !== '' || !ScType.from(subj.scType).isConst()) continue;
    if (
      link.content.data.length === 0 ||
      (link.content.kind !== 'string' &&
        link.content.kind !== 'int' &&
        link.content.kind !== 'real' &&
        link.content.kind !== 'url')
    ) {
      continue;
    }

    const lang = langByLinkId.get(link.id) ?? (/[\u0400-\u04FF]/.test(link.content.data) ? 'lang_ru' : 'lang_en');
    let map = drawn.get(subj.id);
    if (map === undefined) {
      map = {};
      drawn.set(subj.id, map);
    }
    if (!Object.hasOwn(map, lang)) {
      map[lang] = link.content.data;
    }
  }

  return drawn;
}
