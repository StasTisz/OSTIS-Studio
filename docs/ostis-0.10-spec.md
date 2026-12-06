# Спецификация стандарта OSTIS 0.10 для OSTIS Studio

Эта справка кратко и по делу описывает современный стандарт **OSTIS 0.10** (`ostis-ai/sc-machine` + грамматика `scs.g4`), на который опирается OSTIS Studio. Все валидные примеры SCs ниже автоматически проверяются тестами при каждой сборке.

---

## 1. OSTIS 0.10 и наследие KBE / GWF

В экосистеме ОСТИС существуют два несовместимых поколения инструментов:

| Критерий             | Старое поколение (`ostis-dev` 0.4, Qt KBE) | Современный стандарт **OSTIS 0.10** (`ostis-ai`)      |
| -------------------- | ------------------------------------------ | ----------------------------------------------------- |
| Основной формат      | XML **GWF 1.6 / 2.0** (`windows-1251`)     | Текстовый **SCs 0.10** (`UTF-8`, грамматика `scs.g4`) |
| Протокол базы знаний | Бинарный `sctp`                            | WebSocket JSON-RPC (`sc-server`, `ts-sc-client`)      |
| Классы sc-классов    | `sc_node_abstract`                         | `sc_node_superclass` (бит `0x1000`)                   |
| Идентификаторы       | Часто кириллица прямо в `idtf`             | Раздельные `system_idtf` (ASCII) и `nrel_main_idtf`   |
| Временные дуги       | Смешанная семантика без разделения         | Общие (`..>`), актуальные (`~>`), неактуальные (`%>`) |

> В OSTIS Studio каноническим форматом без потерь является **SCs 0.10 (`.scs`)**. Формат `.gwf` поддерживается на границе импорта/экспорта для совместимости со старыми файлами — при понижении новых типов 0.10 редактор честно выводит предупреждение.

---

## 2. Битовая модель `ScType` (16 бит)

В `sc-machine` 0.10 тип каждого sc-элемента кодируется 16-битной маской `ScType` по независимым осям:

- **Синтаксическая категория:** `sc_node` (`Node`), `sc_link` (`NodeLink`), `sc_common_edge` (`CommonEdge`), `sc_common_arc` (`CommonArc`), `sc_membership_arc` (`MembershipArc`).
- **Константность:** константа (`Const`), переменная (`Var`, в SCs префикс `_`) или не определена (`Not specified`).
- **Стационарность (для дуг принадлежности):** постоянная (`Perm`) или временная (`Temp`).
- **Позитивность (для дуг принадлежности):** позитивная (`Pos`), негативная (`Neg`) или нечёткая (`Fuz`).
- **Актуальность (для временных дуг):** общая временная (`Temp`), актуальная (`Actual`) или неактуальная (`Inactual`).
- **Семантический подтип узла:** связка (`tuple`), структура (`structure`), ролевое отношение (`role_relation`), неролевое отношение (`non_role_relation`), класс (`class`), суперкласс (`superclass`) или устаревший материальный (`material`).

Правило уточнения `isExtendableTo`: более общий тип можно уточнить до более конкретного в рамках совместимых осей (например, `sc_node` можно уточнить до `sc_node_class`, но не до `sc_membership_arc`, а `Perm` нельзя перевести в `Temp`).

---

## 3. Узлы и `sc-link` (SCg ↔ SCs 0.10)

| Знак на холсте SCg       | Семантика (МОИС)              | Ключевой узел SCs 0.10      | Переменная форма                    |
| ------------------------ | ----------------------------- | --------------------------- | ----------------------------------- |
| Пустой круг / квадрат    | Обычный sc-узел               | `sc_node`                   | `sc_node` + `_id`                   |
| Горизонтальная черта `−` | sc-связка (кортеж)            | `sc_node_tuple`             | `sc_node_tuple` + `_id`             |
| Точка в центре `•`       | sc-структура (контур)         | `sc_node_structure`         | `sc_node_structure` + `_id`         |
| Плюс `+`                 | Ролевое отношение             | `sc_node_role_relation`     | `sc_node_role_relation` + `_id`     |
| Косой крест `×`          | Неролевое отношение           | `sc_node_non_role_relation` | `sc_node_non_role_relation` + `_id` |
| Решётка `#`              | sc-класс (понятие)            | `sc_node_class`             | `sc_node_class` + `_id`             |
| Галочка вверх `∧`        | Класс sc-классов (суперкласс) | `sc_node_superclass`        | `sc_node_superclass` + `_id`        |
| Карточка содержимого     | sc-ссылка / класс sc-ссылок   | `sc_link` / `sc_link_class` | `_[...]` / `sc_link_class`          |

> **Честно об эвристике префиксов:** в `sc-machine` 0.10 префиксы `concept_`, `nrel_`, `rrel_` являются только соглашением об именовании и сами по себе не задают `ScType` — тип нужно объявлять явно (`sc_node_class -> concept_cat;;`). В OSTIS Studio значок, угаданный по префиксу (`inferredScType`), рисуется **полупрозрачным**, пока вы не закрепите его в инспекторе.

> **Важно про `sc_link`:** в `sc-machine` 0.10 с `sc-link` совместим только подтип `sc_link_class`. Попытка приписать ссылке `sc_node_class`, `sc_node_structure` и т.п. вызывает `ExceptionParseError` при сборке в `sc-builder`.

---

## 4. Коннекторы SCs 0.10 (`scs.g4`)

Всего грамматика `scs.g4` задаёт 105 активных коннекторов для 54 уникальных битовых масок (с учётом прямого и обратного направления). Основные семейства:

| Семейство                         | Позитивный | Негативный | Нечёткий | Примечание                                 |
| --------------------------------- | ---------- | ---------- | -------- | ------------------------------------------ |
| Постоянная принадлежность (const) | `->`       | `-         | >`       | `/>`                                       | Обратные: `<-`, `<                      | -`, `</`                                |
| Постоянная принадлежность (var)   | `_->`      | `_-        | >`       | `_/>`                                      | Префикс `_` означает переменную дугу    |
| Общая временная принадлежность    | `..>`      | `..        | >`       | —                                          | Var: `_..>`, `_..                       | >` (в 0.10 нет временной нечёткой дуги) |
| Актуальная временная              | `~>`       | `~         | >`       | —                                          | Var: `_~>`, `_~                         | >`                                      |
| Неактуальная временная            | `%>`       | `%         | >`       | —                                          | Var: `_%>`, `_%                         | >`                                      |
| Неориентированное бинарное ребро  | `<=>`      | —          | —        | Var: `_<=>`; неопределённая конст.: `?<=>` |
| Ориентированная бинарная дуга     | `=>`       | —          | —        | Var: `_=>`; обратная: `<=`; неопр.: `?=>`  |
| Частично заданная принадлежность  | `?->`      | `?-        | >`       | `?.?>`                                     | Также `-?>`, `..?>`, `~?>`, `%?>` и др. |

> **О бейджах в интерфейсе SCg:** для новых типов OSTIS 0.10 с уточнением `Not specified` (актуальные `~>`, неактуальные `%>` и частично заданные `?->` / `?=>`) в официальной документации `sc-machine` помечено `Not specified`. OSTIS Studio отображает на таких дугах аккуратные индикаторы `~`, `%` или `?`, чтобы их можно было отличать на холсте без потери данных при экспорте.

```scs
sc_node_class -> concept_animal; concept_cat; concept_archive;;
sc_node_non_role_relation -> nrel_taxonomy;;

concept_animal -> concept_cat;;
concept_animal ..> concept_cat;;
concept_animal ~> concept_cat;;
concept_animal %> concept_archive;;
concept_animal -|> concept_archive;;
concept_animal /> concept_archive;;
concept_animal ?-> concept_cat;;
concept_animal => nrel_taxonomy: concept_cat;;
```

---

## 5. `system_idtf` vs многоязычный `nrel_main_idtf`

В грамматике `scs.g4` системный идентификатор (`ID_SYSTEM`) допускает **только символы `[a-zA-Z0-9_.]`**. Ведущее подчёркивание `_name` жёстко зарезервировано за переменными (`_x` должен иметь переменный тип, константа не должна начинаться с `_`).

Почему нельзя писать русский текст как `system_idtf`:

1. Синтаксически `sc-builder` отвергнет любой не-ASCII символ вне квадратных скобок `[...]`.
2. В старой программе KBE люди рисовали узлы сразу с русскими именами в `idtf`, не различая системный и основной идентификаторы. При экспорте в SCs редактор вынужден заводить технические имена `..node_1`, `..node_2` и плодить лишние связки `nrel_main_idtf`.
3. Правило OSTIS 0.10: в `system_idtf` — краткий английский код (`concept_planet`, `nrel_distance`), а человекочитаемые русские и английские названия — через `nrel_main_idtf` и языки `lang_ru`, `lang_en`.

```scs
sc_node_class -> concept_planet; lang_ru; lang_en;;
sc_node_non_role_relation -> nrel_main_idtf;;

concept_planet
  => nrel_main_idtf:
    [планета] (* <- lang_ru;; *);
    [planet] (* <- lang_en;; *);;
```

Контрпример — кириллица на месте `ID_SYSTEM` недопустима:

```scs invalid
планета -> земля;;
```

---

## 6. `sc-link`, URL, контуры `[* ... *]`, множества и кортежи

- **Текстовые/числовые sc-ссылки:** записываются в квадратных скобках `[содержимое]` (константа) или `_[содержимое]` (переменная). Если текст начинается с `*`, первый символ экранируется как `\*` (`[\*текст]`), чтобы парсер не спутал его с началом контура `[*`.
- **URL-ссылки:** записываются в двойных кавычках `"https://..."` или `"file://..."`.
- **Контуры (sc-структуры):** задаются через `имя = [* ... *];;`. Внутри контура можно писать вложенные предложения и предикаты, относящиеся к самому контуру.
- **Множества и кортежи:** анонимные множества `{ a; b }` и упорядоченные кортежи `< a; b >` (автоматически раскрываются через `rrel_1` и `nrel_basic_sequence`).

```scs
sc_node_class -> concept_planet;;
sc_node_non_role_relation -> nrel_basic_sequence; nrel_explanation; nrel_reference;;
sc_node_role_relation -> rrel_1;;
sc_node -> earth; mars; mercury; venus;;

solar_orbit_model = [*
  concept_planet -> { earth; mars };;
*];;

planet_order = [*
  concept_planet -> < mercury; venus >;;
*];;

solar_orbit_model => nrel_explanation: [Модель планет земной группы];;
earth => nrel_reference: "https://github.com/ostis-ai/sc-machine";;
```

---

## 7. Подтверждённые ключевые узлы из `ostis-standard`

Все перечисленные системные идентификаторы сверены с базой `ostis-ai/ostis-standard`:

| Категория                      | Ключевые узлы OSTIS 0.10                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Идентификаторы и пояснения     | `nrel_main_idtf`, `nrel_idtf`, `nrel_system_identifier`, `rrel_key_sc_element`, `nrel_sc_text_translation`, `nrel_using_constants`, `rrel_example`, `definition`, `statement`, `lang_ru`, `lang_en`                                                                                                                                                                                                         |
| Теория множеств и отношения    | `nrel_inclusion`, `nrel_strict_inclusion`, `nrel_subdividing`, `nrel_combination`, `nrel_intersection`, `nrel_first_domain`, `nrel_second_domain`, `nrel_definitional_domain`, `nrel_functional_mapping`, `relation`, `binary_relation`, `oriented_relation`, `transitive_relation`, `antitransitive_relation`, `symmetric_relation`, `asymmetric_relation`, `reflexive_relation`, `antireflexive_relation` |
| Предметные области и онтологии | `subject_domain`, `nrel_ontology`, `nrel_private_subject_domain`, `structural_specification`, `theoretic_set_ontology`, `rrel_maximum_studied_object_class`, `rrel_not_maximum_studied_object_class`, `rrel_explored_relation`                                                                                                                                                                              |

---

## 8. Шпаргалка «Без `ExceptionParseError` в `sc-builder` 0.10»

1. Каждое предложение верхнего уровня и каждое внутреннее предложение внутри `(* ... *)` завершается ровно **двойной** точкой с запятой `;;`.
2. Пустые блоки `(* *)` и пустые множества `{}` / `<>` в грамматике `scs.g4` запрещены (пустой контур `[* *]` допустим).
3. Префиксный синтаксис типа `type#name` работает **только** в тройках 1-го уровня с разделителем `|` (`sc_node_class#x | sc_main_arc#a | sc_node#y;;`), но не в предложениях 4-го уровня с `->`.
4. Избегайте устаревших коннекторов и ключевых узлов 0.6: вместо `<>` пишите `?<=>`, вместо `>` — `?=>`, вместо `sc_node_struct` — `sc_node_structure`, вместо `sc_node_not_binary_tuple` — `sc_node_tuple`, вместо `sc_node_norole_relation` — `sc_node_non_role_relation`.

Типичные ошибки, которые `sc-builder` отклонит сразу:

```scs invalid
concept_a (* *);;
```

```scs invalid
concept_a -> {};;
```

```scs invalid
sc_node_class#concept_a -> concept_b;;
```

Первоисточники стандарта на GitHub:

- [Репозиторий sc-machine (C++, SCs-грамматика, WebSocket sc-server)](https://github.com/ostis-ai/sc-machine)
- [Стандарт ОСТИС (ostis-standard)](https://github.com/ostis-ai/ostis-standard)
- [Официальный клиент ts-sc-client](https://github.com/ostis-ai/ts-sc-client)
