/*
 * Russian UI labels: tool names/hints (hotkeys derived from `TOOL_HOTKEY` — the single source
 * shared with the key handler) and short palette captions for every canonical OSTIS 0.10
 * node / pair `scType` (with graceful fallbacks for legacy GWF and partial 0.10 masks).
 */

import { CANONICAL_PAIR_TYPES_010, ScType, decomposeNodeScType } from '../core/types.ts';
import { EDITOR_TOOLS, TOOL_HOTKEY, type EditorTool } from '../input/types.ts';
import { mapPairToScs } from '../serialization/scs/mapping.ts';

const TOOL_TEXT: Readonly<Record<EditorTool, { label: string; hint: string }>> = {
  select: { label: 'Выбор', hint: 'Клик — выбор, перетаскивание — перемещение, пустое место — панорама' },
  node: { label: 'Узел', hint: 'Тап / клик — создать sc.g-узел выбранного типа' },
  pair: { label: 'Пара / Дуга', hint: 'Проведите от элемента к элементу (или в пустое место)' },
  bus: { label: 'Шина', hint: 'Проведите штрих от существующего узла, чтобы вытянуть шину' },
  contour: { label: 'Контур', hint: 'Обведите элементы замкнутым штрихом, чтобы объединить в контур' },
  eraser: { label: 'Ластик', hint: 'Тап по изгибу — удалить узел изгиба; штрих по элементам — удалить целиком' },
};

export const TOOL_META: readonly {
  readonly id: EditorTool;
  readonly label: string;
  readonly hotkey: string;
  readonly hint: string;
}[] = EDITOR_TOOLS.map((id) => ({ id, ...TOOL_TEXT[id], hotkey: TOOL_HOTKEY[id] }));

const NODE_LABELS = new Map<number, string>([
  [ScType.Node.value, 'sc-узел (неопр. константность)'],
  [ScType.ConstNode.value, 'Константный sc-узел'],
  [ScType.ConstNodeTuple.value, 'sc-связка / кортеж (const)'],
  [ScType.ConstNodeStructure.value, 'sc-структура (const)'],
  [ScType.ConstNodeRole.value, 'Ролевое sc-отношение (const)'],
  [ScType.ConstNodeNonRole.value, 'Неролевое sc-отношение (const)'],
  [ScType.ConstNodeClass.value, 'sc-класс (const)'],
  [ScType.ConstNodeSuperclass.value, 'sc-класс sc-классов (const)'],
  [ScType.ConstNodeMaterial.value, 'Материальный (legacy GWF, const)'],
  [ScType.VarNode.value, 'Переменный sc-узел'],
  [ScType.VarNodeTuple.value, 'sc-связка / кортеж (var)'],
  [ScType.VarNodeStructure.value, 'sc-структура (var)'],
  [ScType.VarNodeRole.value, 'Ролевое sc-отношение (var)'],
  [ScType.VarNodeNonRole.value, 'Неролевое sc-отношение (var)'],
  [ScType.VarNodeClass.value, 'sc-класс (var)'],
  [ScType.VarNodeSuperclass.value, 'sc-класс sc-классов (var)'],
  [ScType.VarNodeMaterial.value, 'Материальный (var, legacy GWF)'],
  [ScType.NodeLink.value, 'sc-ссылка (неопр. конст.)'],
  [ScType.ConstNodeLink.value, 'Константная sc-ссылка'],
  [ScType.VarNodeLink.value, 'Переменная sc-ссылка'],
  [ScType.NodeLinkClass.value, 'Класс sc-ссылок (неопр. конст.)'],
  [ScType.ConstNodeLinkClass.value, 'Константный класс sc-ссылок'],
  [ScType.VarNodeLinkClass.value, 'Переменный класс sc-ссылок'],
]);

const SHORT_NODE_LABELS = new Map<number, string>([
  [ScType.Node.value, 'Узел'],
  [ScType.ConstNode.value, 'sc-узел'],
  [ScType.ConstNodeTuple.value, 'Связка'],
  [ScType.ConstNodeStructure.value, 'Структ.'],
  [ScType.ConstNodeRole.value, 'Роль'],
  [ScType.ConstNodeNonRole.value, 'Нерол.'],
  [ScType.ConstNodeClass.value, 'Класс'],
  [ScType.ConstNodeSuperclass.value, 'Суперкл.'],
  [ScType.ConstNodeMaterial.value, 'Матер.'],
  [ScType.VarNode.value, 'sc-узел_'],
  [ScType.VarNodeTuple.value, 'Связка_'],
  [ScType.VarNodeStructure.value, 'Структ._'],
  [ScType.VarNodeRole.value, 'Роль_'],
  [ScType.VarNodeNonRole.value, 'Нерол._'],
  [ScType.VarNodeClass.value, 'Класс_'],
  [ScType.VarNodeSuperclass.value, 'Супер._'],
  [ScType.VarNodeMaterial.value, 'Матер._'],
]);

const PAIR_LABELS = new Map<number, string>([
  [ScType.ConstPermPosArc.value, 'Конст. пост. позит. дуга принадлежности ->'],
  [ScType.VarPermPosArc.value, 'Перем. пост. позит. дуга принадлежности _->'],
  [ScType.ConstPermNegArc.value, 'Конст. пост. негат. дуга принадлежности -|>'],
  [ScType.VarPermNegArc.value, 'Перем. пост. негат. дуга принадлежности _-|>'],
  [ScType.ConstFuzArc.value, 'Конст. нечёткая дуга принадлежности />'],
  [ScType.VarFuzArc.value, 'Перем. нечёткая дуга принадлежности _/>'],
  [ScType.ConstTempPosArc.value, 'Конст. врем. позит. дуга принадлежности ..>'],
  [ScType.VarTempPosArc.value, 'Перем. врем. позит. дуга принадлежности _..>'],
  [ScType.ConstActualTempPosArc.value, 'Конст. актуальная врем. позит. дуга ~>'],
  [ScType.VarActualTempPosArc.value, 'Перем. актуальная врем. позит. дуга _~>'],
  [ScType.ConstInactualTempPosArc.value, 'Конст. неактуальная врем. позит. дуга %>'],
  [ScType.VarInactualTempPosArc.value, 'Перем. неактуальная врем. позит. дуга _%>'],
  [ScType.ConstTempNegArc.value, 'Конст. врем. негат. дуга принадлежности ..|>'],
  [ScType.VarTempNegArc.value, 'Перем. врем. негат. дуга принадлежности _..|>'],
  [ScType.ConstActualTempNegArc.value, 'Конст. актуальная врем. негат. дуга ~|>'],
  [ScType.VarActualTempNegArc.value, 'Перем. актуальная врем. негат. дуга _~|>'],
  [ScType.ConstInactualTempNegArc.value, 'Конст. неактуальная врем. негат. дуга %|>'],
  [ScType.VarInactualTempNegArc.value, 'Перем. неактуальная врем. негат. дуга _%|>'],
  [ScType.ConstCommonArc.value, 'Константная sc-дуга общего вида =>'],
  [ScType.VarCommonArc.value, 'Переменная sc-дуга общего вида _=>'],
  [ScType.ConstCommonEdge.value, 'Константное sc-ребро <=>'],
  [ScType.VarCommonEdge.value, 'Переменное sc-ребро _<=>'],
  [ScType.MembershipArc.value, 'sc-дуга принадлежности ?.?> (неопр. конст.)'],
  [ScType.CommonArc.value, 'sc-дуга общего вида ?=> (неопр. конст.)'],
  [ScType.CommonEdge.value, 'sc-ребро общего вида ?<=> (неопр. конст.)'],
]);

const SHORT_PAIR_LABELS = new Map<number, string>(
  CANONICAL_PAIR_TYPES_010.map((scType) => [scType, mapPairToScs(scType).connector]),
);

export function getNodeTypeLabel(scType: number): string {
  const exact = NODE_LABELS.get(scType);
  if (exact !== undefined) return exact;
  const d = decomposeNodeScType(scType);
  return `sc-узел (${d.constancy}, ${d.semantic})`;
}

export function getShortNodeLabel(scType: number): string {
  return SHORT_NODE_LABELS.get(scType) ?? 'Узел';
}

export function getPairTypeLabel(scType: number, legacyTemporalFuzzy?: boolean): string {
  if (legacyTemporalFuzzy) {
    return ScType.from(scType).isVar()
      ? 'Перем. врем. нечёткая дуга (legacy GWF)'
      : 'Конст. врем. нечёткая дуга (legacy GWF)';
  }
  const exact = PAIR_LABELS.get(scType);
  if (exact !== undefined) return exact;
  return `Коннектор 0.10 (${mapPairToScs(scType).connector})`;
}

export function getShortPairLabel(scType: number): string {
  return SHORT_PAIR_LABELS.get(scType) ?? mapPairToScs(scType).connector;
}
