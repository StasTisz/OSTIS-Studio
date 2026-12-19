/*
 * Native Russian UI labels: element kinds, tool names/hints (hotkeys derived from `TOOL_HOTKEY`),
 * grouped OSTIS 0.10 palettes, and full descriptions for every canonical and legacy SCg type.
 */

import type { ElementKind } from '../core/model.ts';
import { CANONICAL_PAIR_TYPES_010, ScType, decomposeNodeScType } from '../core/types.ts';
import { EDITOR_TOOLS, TOOL_HOTKEY, type EditorTool } from '../input/types.ts';
import { mapPairToScs } from '../serialization/scs/mapping.ts';

/** Russian display names for each SCg element kind (plus visible `sc-link`). */
export const ELEMENT_KIND_LABELS: Readonly<Record<ElementKind | 'link', string>> = {
  node: 'Узел',
  link: 'Ссылка',
  pair: 'Коннектор',
  bus: 'Шина',
  contour: 'Контур',
};

const TOOL_TEXT: Readonly<Record<EditorTool, { label: string; hint: string }>> = {
  select: { label: 'Выбор', hint: 'Клик — выбор, перетаскивание — перемещение, пустое место — панорама' },
  node: { label: 'Узел', hint: 'Тап или клик — создать sc-узел выбранного типа' },
  pair: { label: 'Коннектор', hint: 'Проведите от элемента к элементу (или в пустое место)' },
  bus: { label: 'Шина', hint: 'Проведите штрих от узла, чтобы вытянуть шину' },
  contour: { label: 'Контур', hint: 'Обведите элементы замкнутым штрихом, чтобы объединить их в контур' },
  eraser: { label: 'Ластик', hint: 'Тап по изгибу — удалить узел изгиба; штрих по элементам — удалить целиком' },
};

/** Ordered dock metadata (Russian label, tooltip hint, and single-source hotkey) for every `EditorTool`. */
export const TOOL_META: readonly {
  readonly id: EditorTool;
  readonly label: string;
  readonly hotkey: string;
  readonly hint: string;
}[] = EDITOR_TOOLS.map((id) => ({ id, ...TOOL_TEXT[id], hotkey: TOOL_HOTKEY[id] }));

/** Named group of canonical OSTIS 0.10 `ScType` bitmasks displayed in a tool sub-palette. */
export interface PaletteGroup {
  readonly title: string;
  readonly types: readonly number[];
}

/** Grouped OSTIS 0.10 node types exposed in the Node tool palette. */
export const NODE_PALETTE_GROUPS: readonly PaletteGroup[] = [
  {
    title: 'Константные',
    types: [
      ScType.ConstNode.value,
      ScType.ConstNodeTuple.value,
      ScType.ConstNodeStructure.value,
      ScType.ConstNodeRole.value,
      ScType.ConstNodeNonRole.value,
      ScType.ConstNodeClass.value,
      ScType.ConstNodeSuperclass.value,
    ],
  },
  {
    title: 'Переменные',
    types: [
      ScType.VarNode.value,
      ScType.VarNodeTuple.value,
      ScType.VarNodeStructure.value,
      ScType.VarNodeRole.value,
      ScType.VarNodeNonRole.value,
      ScType.VarNodeClass.value,
      ScType.VarNodeSuperclass.value,
    ],
  },
  {
    title: 'Общие',
    types: [ScType.Node.value],
  },
];

/** Grouped OSTIS 0.10 connector types exposed in the Pair/Connector tool palette. */
export const PAIR_PALETTE_GROUPS: readonly PaletteGroup[] = [
  {
    title: 'Постоянные',
    types: [
      ScType.ConstPermPosArc.value,
      ScType.VarPermPosArc.value,
      ScType.ConstPermNegArc.value,
      ScType.VarPermNegArc.value,
      ScType.ConstFuzArc.value,
      ScType.VarFuzArc.value,
    ],
  },
  {
    title: 'Временные',
    types: [
      ScType.ConstTempPosArc.value,
      ScType.VarTempPosArc.value,
      ScType.ConstActualTempPosArc.value,
      ScType.VarActualTempPosArc.value,
      ScType.ConstInactualTempPosArc.value,
      ScType.VarInactualTempPosArc.value,
      ScType.ConstTempNegArc.value,
      ScType.VarTempNegArc.value,
      ScType.ConstActualTempNegArc.value,
      ScType.VarActualTempNegArc.value,
      ScType.ConstInactualTempNegArc.value,
      ScType.VarInactualTempNegArc.value,
    ],
  },
  {
    title: 'Общие',
    types: [
      ScType.ConstCommonArc.value,
      ScType.VarCommonArc.value,
      ScType.ConstCommonEdge.value,
      ScType.VarCommonEdge.value,
      ScType.MembershipArc.value,
      ScType.CommonArc.value,
      ScType.CommonEdge.value,
    ],
  },
];

const NODE_LABELS = new Map<number, string>([
  [ScType.Node.value, 'sc-узел (неопределённой константности)'],
  [ScType.ConstNode.value, 'Константный sc-узел'],
  [ScType.ConstNodeTuple.value, 'Константная sc-связка (кортеж)'],
  [ScType.ConstNodeStructure.value, 'Константная sc-структура'],
  [ScType.ConstNodeRole.value, 'Константное ролевое отношение'],
  [ScType.ConstNodeNonRole.value, 'Константное неролевое отношение'],
  [ScType.ConstNodeClass.value, 'Константный sc-класс'],
  [ScType.ConstNodeSuperclass.value, 'Константный sc-класс sc-классов'],
  [ScType.ConstNodeMaterial.value, 'Материальный sc-узел (legacy GWF)'],
  [ScType.VarNode.value, 'Переменный sc-узел'],
  [ScType.VarNodeTuple.value, 'Переменная sc-связка (кортеж)'],
  [ScType.VarNodeStructure.value, 'Переменная sc-структура'],
  [ScType.VarNodeRole.value, 'Переменное ролевое отношение'],
  [ScType.VarNodeNonRole.value, 'Переменное неролевое отношение'],
  [ScType.VarNodeClass.value, 'Переменный sc-класс'],
  [ScType.VarNodeSuperclass.value, 'Переменный sc-класс sc-классов'],
  [ScType.VarNodeMaterial.value, 'Переменный материальный узел (legacy GWF)'],
  [ScType.NodeLink.value, 'sc-ссылка (неопределённой константности)'],
  [ScType.ConstNodeLink.value, 'Константная sc-ссылка'],
  [ScType.VarNodeLink.value, 'Переменная sc-ссылка'],
  [ScType.NodeLinkClass.value, 'Класс sc-ссылок (неопределённой константности)'],
  [ScType.ConstNodeLinkClass.value, 'Константный класс sc-ссылок'],
  [ScType.VarNodeLinkClass.value, 'Переменный класс sc-ссылок'],
]);

const SHORT_NODE_LABELS = new Map<number, string>([
  [ScType.Node.value, 'Узел'],
  [ScType.ConstNode.value, 'sc-узел'],
  [ScType.ConstNodeTuple.value, 'Связка'],
  [ScType.ConstNodeStructure.value, 'Структура'],
  [ScType.ConstNodeRole.value, 'Роль'],
  [ScType.ConstNodeNonRole.value, 'Нерол.'],
  [ScType.ConstNodeClass.value, 'Класс'],
  [ScType.ConstNodeSuperclass.value, 'Надкл.'],
  [ScType.ConstNodeMaterial.value, 'Матер.'],
  [ScType.VarNode.value, 'Узел_'],
  [ScType.VarNodeTuple.value, 'Связка_'],
  [ScType.VarNodeStructure.value, 'Структ._'],
  [ScType.VarNodeRole.value, 'Роль_'],
  [ScType.VarNodeNonRole.value, 'Нерол._'],
  [ScType.VarNodeClass.value, 'Класс_'],
  [ScType.VarNodeSuperclass.value, 'Надкл._'],
  [ScType.VarNodeMaterial.value, 'Матер._'],
  [ScType.NodeLink.value, 'Ссылка'],
  [ScType.ConstNodeLink.value, 'Ссылка'],
  [ScType.VarNodeLink.value, 'Ссылка_'],
  [ScType.NodeLinkClass.value, 'Кл. ссыл.'],
  [ScType.ConstNodeLinkClass.value, 'Кл. ссыл.'],
  [ScType.VarNodeLinkClass.value, 'Кл. ссыл._'],
]);

const PAIR_LABELS = new Map<number, string>([
  [ScType.ConstPermPosArc.value, 'Константная постоянная позитивная дуга ->'],
  [ScType.VarPermPosArc.value, 'Переменная постоянная позитивная дуга _->'],
  [ScType.ConstPermNegArc.value, 'Константная постоянная негативная дуга -|>'],
  [ScType.VarPermNegArc.value, 'Переменная постоянная негативная дуга _-|>'],
  [ScType.ConstFuzArc.value, 'Константная нечёткая дуга принадлежности />'],
  [ScType.VarFuzArc.value, 'Переменная нечёткая дуга принадлежности _/>'],
  [ScType.ConstTempPosArc.value, 'Константная временная позитивная дуга ..>'],
  [ScType.VarTempPosArc.value, 'Переменная временная позитивная дуга _..>'],
  [ScType.ConstActualTempPosArc.value, 'Константная актуальная временная позитивная дуга ~>'],
  [ScType.VarActualTempPosArc.value, 'Переменная актуальная временная позитивная дуга _~>'],
  [ScType.ConstInactualTempPosArc.value, 'Константная неактуальная временная позитивная дуга %>'],
  [ScType.VarInactualTempPosArc.value, 'Переменная неактуальная временная позитивная дуга _%>'],
  [ScType.ConstTempNegArc.value, 'Константная временная негативная дуга ..|>'],
  [ScType.VarTempNegArc.value, 'Переменная временная негативная дуга _..|>'],
  [ScType.ConstActualTempNegArc.value, 'Константная актуальная временная негативная дуга ~|>'],
  [ScType.VarActualTempNegArc.value, 'Переменная актуальная временная негативная дуга _~|>'],
  [ScType.ConstInactualTempNegArc.value, 'Константная неактуальная временная негативная дуга %|>'],
  [ScType.VarInactualTempNegArc.value, 'Переменная неактуальная временная негативная дуга _%|>'],
  [ScType.ConstCommonArc.value, 'Константная дуга общего вида =>'],
  [ScType.VarCommonArc.value, 'Переменная дуга общего вида _=>'],
  [ScType.ConstCommonEdge.value, 'Константное бинарное ребро <=>'],
  [ScType.VarCommonEdge.value, 'Переменное бинарное ребро _<=>'],
  [ScType.MembershipArc.value, 'Дуга принадлежности (неопр. конст.) ?.?>'],
  [ScType.CommonArc.value, 'Дуга общего вида (неопр. конст.) ?=>'],
  [ScType.CommonEdge.value, 'Бинарное ребро (неопр. конст.) ?<=>'],
]);

const SHORT_PAIR_LABELS = new Map<number, string>(
  CANONICAL_PAIR_TYPES_010.map((scType) => [scType, mapPairToScs(scType).connector]),
);

const SEMANTIC_RU: Readonly<Record<string, string>> = {
  general: 'общий',
  tuple: 'связка',
  structure: 'структура',
  role: 'ролевое отношение',
  non_role: 'неролевое отношение',
  class: 'класс',
  superclass: 'класс классов',
  material: 'материальный',
};

const CONSTANCY_RU: Readonly<Record<string, string>> = {
  const: 'константный',
  var: 'переменный',
  unspecified: 'неопр. константность',
};

/** Returns the full Russian description for an OSTIS 0.10 node/link `ScType` bitmask. */
export function getNodeTypeLabel(scType: number): string {
  const exact = NODE_LABELS.get(scType);
  if (exact !== undefined) return exact;
  const d = decomposeNodeScType(scType);
  return `sc-узел (${CONSTANCY_RU[d.constancy] ?? d.constancy}, ${SEMANTIC_RU[d.semantic] ?? d.semantic})`;
}

/** Returns a concise Russian palette label for a node `ScType` bitmask. */
export function getShortNodeLabel(scType: number): string {
  return SHORT_NODE_LABELS.get(scType) ?? 'Узел';
}

/** Returns the full Russian description for an OSTIS 0.10 connector `ScType` (with legacy GWF annotation when flagged). */
export function getPairTypeLabel(scType: number, legacyTemporalFuzzy?: boolean): string {
  if (legacyTemporalFuzzy) {
    return ScType.from(scType).isVar()
      ? 'Переменная временная нечёткая дуга (legacy GWF)'
      : 'Константная временная нечёткая дуга (legacy GWF)';
  }
  const exact = PAIR_LABELS.get(scType);
  if (exact !== undefined) return exact;
  return `Коннектор 0.10 (${mapPairToScs(scType).connector})`;
}

/** Returns a concise Russian palette label (or SCs operator fallback) for a connector `ScType`. */
export function getShortPairLabel(scType: number): string {
  return SHORT_PAIR_LABELS.get(scType) ?? mapPairToScs(scType).connector;
}
