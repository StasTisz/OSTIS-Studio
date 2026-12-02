/*
 * Russian UI labels: tool names/hints (hotkeys derived from `TOOL_HOTKEY` — the single source
 * shared with the key handler) and short palette captions for every SCg node / pair alias
 * (pair captions derived from the SCs connector tables where possible).
 */

import type { NodeTypeAlias, PairTypeAlias } from '../core/types.ts';
import { allPairTypeAliases } from '../core/types.ts';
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

export const NODE_TYPE_LABELS: Readonly<Record<NodeTypeAlias, string>> = {
  'node/-/not_define': 'sc-узел (неопр. константность)',
  'node/const/general': 'Константный sc-узел',
  'node/const/tuple': 'sc-связка / кортеж (const)',
  'node/const/struct': 'sc-структура (const)',
  'node/const/role': 'Ролевое sc-отношение (const)',
  'node/const/relation': 'Неролевое sc-отношение (const)',
  'node/const/group': 'sc-класс (const)',
  'node/const/abstract': 'sc-класс sc-классов (const)',
  'node/const/material': 'Материальный (legacy GWF, const)',
  'node/var/general': 'Переменный sc-узел',
  'node/var/tuple': 'sc-связка / кортеж (var)',
  'node/var/struct': 'sc-структура (var)',
  'node/var/role': 'Ролевое sc-отношение (var)',
  'node/var/relation': 'Неролевое sc-отношение (var)',
  'node/var/group': 'sc-класс (var)',
  'node/var/abstract': 'sc-класс sc-классов (var)',
  'node/var/material': 'Материальный (var, legacy GWF)',
};

/** Pair captions are the SCs connector spelling; only the two legacy temporal-fuzzy pairs differ. */
const PAIR_LABEL_OVERRIDES: Readonly<Partial<Record<PairTypeAlias, string>>> = {
  'pair/const/fuz/temp/orient/accessory': 't/>',
  'pair/var/fuz/temp/orient/accessory': 't_/>',
};

export const SHORT_PAIR_LABELS: Readonly<Record<PairTypeAlias, string>> = Object.fromEntries(
  allPairTypeAliases().map((alias) => [alias, PAIR_LABEL_OVERRIDES[alias] ?? mapPairToScs(alias).connector]),
) as Readonly<Record<PairTypeAlias, string>>;

export const SHORT_NODE_LABELS: Readonly<Record<NodeTypeAlias, string>> = {
  'node/-/not_define': 'Узел',
  'node/const/general': 'sc-узел',
  'node/const/tuple': 'Связка',
  'node/const/struct': 'Структ.',
  'node/const/role': 'Роль',
  'node/const/relation': 'Нерол.',
  'node/const/group': 'Класс',
  'node/const/abstract': 'Суперкл.',
  'node/const/material': 'Матер.',
  'node/var/general': 'sc-узел_',
  'node/var/tuple': 'Связка_',
  'node/var/struct': 'Структ._',
  'node/var/role': 'Роль_',
  'node/var/relation': 'Нерол._',
  'node/var/group': 'Класс_',
  'node/var/abstract': 'Супер._',
  'node/var/material': 'Матер._',
};

export const PAIR_TYPE_LABELS: Readonly<Record<PairTypeAlias, string>> = {
  'pair/const/pos/perm/orient/accessory': 'Конст. пост. позит. дуга принадлежности ->',
  'pair/var/pos/perm/orient/accessory': 'Перем. пост. позит. дуга принадлежности _->',
  'pair/const/neg/perm/orient/accessory': 'Конст. пост. негат. дуга принадлежности -|>',
  'pair/var/neg/perm/orient/accessory': 'Перем. пост. негат. дуга принадлежности _-|>',
  'pair/const/fuz/perm/orient/accessory': 'Конст. нечёткая дуга принадлежности />',
  'pair/var/fuz/perm/orient/accessory': 'Перем. нечёткая дуга принадлежности _/>',
  'pair/const/pos/temp/orient/accessory': 'Конст. врем. позит. дуга принадлежности ..>',
  'pair/var/pos/temp/orient/accessory': 'Перем. врем. позит. дуга принадлежности _..>',
  'pair/const/neg/temp/orient/accessory': 'Конст. врем. негат. дуга принадлежности ..|>',
  'pair/var/neg/temp/orient/accessory': 'Перем. врем. негат. дуга принадлежности _..|>',
  'pair/const/fuz/temp/orient/accessory': 'Конст. врем. нечёткая дуга (legacy)',
  'pair/var/fuz/temp/orient/accessory': 'Перем. врем. нечёткая дуга (legacy)',
  'pair/const/-/-/orient': 'Константная sc-дуга общего вида =>',
  'pair/var/-/-/orient': 'Переменная sc-дуга общего вида _=>',
  'pair/const/-/-/noorient': 'Константное sc-ребро <=>',
  'pair/var/-/-/noorient': 'Переменное sc-ребро _<=>',
  'pair/-/-/-/orient/accessory': 'sc-дуга принадлежности ?.?> (неопр. конст.)',
  'pair/-/-/-/orient': 'sc-дуга общего вида ?=> (неопр. конст.)',
  'pair/-/-/-/noorient': 'sc-ребро общего вида ?<=> (неопр. конст.)',
};
