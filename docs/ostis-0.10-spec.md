# Шпаргалка и спецификация стандарта OSTIS 0.10

Живое практическое руководство по современному стандарту **OSTIS 0.10** (`ostis-ai/sc-machine` + грамматика `scs.g4`) и методике моделирования баз знаний в экосистеме OSTIS. Все рабочие примеры SCs можно загрузить на холст одной кнопкой **«На холст»** — и все они автоматически проверяются тестами при каждой сборке.

---

## 1. OSTIS 0.10 и старое поколение (KBE / GWF)

В экосистеме ОСТИС два разных поколения форматов и инструментов:

| Критерий             | Старое поколение (`ostis-dev` 0.4, Qt KBE) | Современный стандарт **OSTIS 0.10** (`ostis-ai`)      |
| -------------------- | ------------------------------------------ | ----------------------------------------------------- |
| Основной формат      | XML **GWF 1.6 / 2.0** (`windows-1251`)     | Текстовый **SCs 0.10** (`UTF-8`, грамматика `scs.g4`) |
| Связь с базой знаний | Бинарный `sctp`                            | WebSocket JSON-RPC (`sc-server`, `ts-sc-client`)      |
| Класс sc-классов     | `sc_node_abstract`                         | `sc_node_superclass` (бит `0x1000`)                   |
| Идентификаторы       | Часто кириллица прямо в `idtf`             | Раздельные `system_idtf` (ASCII) и `nrel_main_idtf`   |
| Временные дуги       | Смешанные типы без разделения              | Общие (`..>`), актуальные (`~>`), неактуальные (`%>`) |

> Канонический формат без потерь в OSTIS Studio — **SCs 0.10 (`.scs`)**. Формат `.gwf` оставлен для открытия старых файлов; при сохранении новых конструкций 0.10 в `.gwf` редактор честно предупредит об упрощении типов.

---

## 2. Битовая модель `ScType` (16 бит)

В `sc-machine` 0.10 тип каждого элемента описывается 16-битной маской `ScType` по независимым осям:

- **Синтаксическая категория:** `sc_node` (`Node`), `sc_link` (`NodeLink`), `sc_common_edge` (`CommonEdge`), `sc_common_arc` (`CommonArc`), `sc_membership_arc` (`MembershipArc`).
- **Константность:** константа (`Const`), переменная (`Var`, в SCs префикс `_`) или не определена (`Not specified`).
- **Стационарность (для дуг принадлежности):** постоянная (`Perm`) или временная (`Temp`).
- **Позитивность (для дуг принадлежности):** позитивная (`Pos`), негативная (`Neg`) или нечёткая (`Fuz`).
- **Актуальность (для временных дуг):** общая временная (`Temp`), актуальная (`Actual`) или неактуальная (`Inactual`).
- **Семантический подтип узла:** связка (`tuple`), структура (`structure`), ролевое отношение (`role_relation`), неролевое отношение (`non_role_relation`), класс (`class`), суперкласс (`superclass`) или устаревший материальный (`material`).

Правило уточнения `isExtendableTo`: общий тип можно уточнить до более конкретного в пределах совместимых осей (например, `sc_node` → `sc_node_class`, но не `sc_node` → `sc_membership_arc`, и не `Perm` → `Temp`).

---

## 3. Алфавит узлов и `sc-link` (SCg ↔ SCs 0.10)

| На холсте SCg                                    | Семантика                 | Ключевой узел SCs 0.10      | Для чего используют                               |
| ------------------------------------------------ | ------------------------- | --------------------------- | ------------------------------------------------- |
| ![Узел константный](glyphs/node_general.svg)     | Обычный константный узел  | `sc_node`                   | Конкретный объект, событие, город, человек        |
| ![Узел переменный](glyphs/node_var.svg)          | Обычный переменный узел   | `sc_node` + `_имя`          | Переменная внутри поискового шаблона              |
| ![sc-связка](glyphs/node_tuple.svg)              | sc-связка (кортеж)        | `sc_node_tuple`             | Связка из 2+ участников (ситуация, дата, состав)  |
| ![sc-структура](glyphs/node_structure.svg)       | sc-структура (контур)     | `sc_node_structure`         | Предметная область, онтология, шаблон поиска      |
| ![Ролевое отношение](glyphs/node_role.svg)       | Ролевое отношение (`'`)   | `sc_node_role_relation`     | Роль элемента в связке (`rrel_example`, `rrel_1`) |
| ![Неролевое отношение](glyphs/node_non_role.svg) | Неролевое отношение (`*`) | `sc_node_non_role_relation` | Связь между объектами/связками (`nrel_inclusion`) |
| ![sc-класс](glyphs/node_class.svg)               | sc-класс (понятие)        | `sc_node_class`             | Абстрактное понятие, множество (`concept_*`)      |
| ![Суперкласс](glyphs/node_superclass.svg)        | Класс sc-классов          | `sc_node_superclass`        | Семейство классов, измеряемый параметр (`^`)      |
| ![sc-ссылка](glyphs/link_card.svg)               | sc-ссылка                 | `sc_link` / `[...]`         | Текст, число, дата, URL-ссылка                    |
| ![Класс sc-ссылок](glyphs/link_class_card.svg)   | Класс sc-ссылок           | `sc_link_class`             | Классифицированная ссылка (шаблон формата)        |

> **Честно об угадывании по префиксу:** в `sc-machine` 0.10 префиксы `concept_`, `nrel_`, `rrel_` — лишь правило хорошего тона, но не объявление типа. Пока вы не зададите `sc_node_class -> ...;;` явно, OSTIS Studio рисует угаданный значок **полупрозрачным** (`inferredScType`) и предлагает кнопку «Закрепить тип».

> **Важно про `sc_link`:** с `sc-link` совместим только подтип `sc_link_class`. Попытка приписать ссылке `sc_node_class` или `sc_node_structure` приведёт к `ExceptionParseError` в `sc-builder`.

---

## 4. Алфавит коннекторов (SCg ↔ SCs 0.10)

Грамматика `scs.g4` содержит 105 активных коннекторов для 54 уникальных битовых масок (с учётом прямых и обратных стрелок). Вот шпаргалка по основным видам:

| Вид SCg                                                               | Прямой | Обратный | Смысл и когда применять                                                         |
| --------------------------------------------------------------------- | ------ | -------- | ------------------------------------------------------------------------------- |
| ![Постоянная позитивная дуга](glyphs/pair_const_perm_pos.svg)         | `->`   | `<-`     | **Принадлежность / роль**: элемент входит в множество, роль `rrel_*` у элемента |
| ![Негативная дуга](glyphs/pair_const_perm_neg.svg)                    | `-     | >`       | `<                                                                              | -`  | Точно **не** принадлежит множеству |
| ![Нечёткая дуга](glyphs/pair_const_perm_fuz.svg)                      | `/>`   | `</`     | Нечёткая (частичная) принадлежность                                             |
| ![Переменная дуга принадлежности](glyphs/pair_var_perm_pos.svg)       | `_->`  | `<-_`    | Переменная принадлежность (для шаблонов поиска)                                 |
| ![Временная дуга](glyphs/pair_const_temp_pos.svg)                     | `..>`  | `<..`    | Общая временная принадлежность (без указания актуальности)                      |
| ![Актуальная временная дуга](glyphs/pair_const_actual_pos.svg)        | `~>`   | `<~`     | Принадлежит **сейчас** (актуальная ситуация)                                    |
| ![Неактуальная временная дуга](glyphs/pair_const_inactual_pos.svg)    | `%>`   | `<%`     | Принадлежало **раньше** / больше не актуально                                   |
| ![Бинарное ребро](glyphs/pair_const_common_edge.svg)                  | `<=>`  | `<=>`    | Неориентированная связь (синонимия, симметричная связка)                        |
| ![Бинарная дуга](glyphs/pair_const_common_arc.svg)                    | `=>`   | `<=`     | Ориентированная связка: **все `nrel_*`**, определения, имена                    |
| ![Переменная бинарная дуга](glyphs/pair_var_common_arc.svg)           | `_=>`  | `<=_`    | Переменная бинарная связка в поисковом шаблоне                                  |
| ![Частично заданная позитивная дуга](glyphs/pair_pos_unspecified.svg) | `?->`  | `<-?`    | Стационарность не уточнена (постоянная или временная)                           |
| ![Общая дуга принадлежности](glyphs/pair_membership_unspecified.svg)  | `?.?>` | `<?.?`   | Не уточнены ни константность, ни стационарность, ни знак                        |

> **О бейджах `~`, `%`, `?` на холсте:** для новых типов 0.10 (`~>`, `%>`, `?->`, `?=>`) в официальной документации `sc-machine` по SCg стоит пометка `Not specified`. OSTIS Studio добавляет компактные индикаторы `~`, `%` или `?` поверх дуги, чтобы эти типы не сливались на схеме и сохранялись без потерь.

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

## 5. Шпаргалка по именованию (OSTIS 0.10 + `scs.g4`)

В OSTIS у каждой сущности два разных имени — **человеческое** (`nrel_main_idtf`) и **системное** (`system_idtf`):

### Правила человеческих идентификаторов (`nrel_main_idtf`)

| Сущность                    | Правило стандарта OSTIS                | Верно                                  | Неверно              |
| --------------------------- | -------------------------------------- | -------------------------------------- | -------------------- |
| sc-класс                    | Единственное число, **строчная** буква | `[книга]`, `[студент]`                 | `[Книга]`, `[книги]` |
| Экземпляр / структура       | Начинается с **заглавной** буквы       | `[Минск]`, `[Предметная область книг]` | `[минск]`            |
| Неролевое отношение         | На конце **звёздочка `*`**             | `[включение*]`, `[автор*]`             | `[включение]`        |
| Ролевое отношение           | На конце **апостроф `'`**              | `[пример']`, `[получатель']`           | `[пример]`           |
| Класс sc-классов (параметр) | На конце **циркумфлекс `^`**           | `[длина^]`, `[мощность^]`              | `[длина]`            |

### Правила системных идентификаторов (`ID_SYSTEM`)

Алфавит системного идентификатора в `scs.g4` строго ограничен ASCII: **`[a-zA-Z0-9_.]`**.

| Префикс        | Что означает                                                 | Пример                       |
| -------------- | ------------------------------------------------------------ | ---------------------------- |
| `concept_`     | Понятие (абсолютный класс)                                   | `concept_book`               |
| `nrel_`        | Неролевое отношение (`*`)                                    | `nrel_author`                |
| `rrel_`        | Ролевое отношение (`'`)                                      | `rrel_borrower`              |
| `_имя`         | **Переменная** (только для var-элементов!)                   | `_book`, `_reader`           |
| `..имя`        | **Локальный** узел (живёт только внутри одного `.scs` файла) | `..book_loan_1`              |
| `.имя`         | **Глобальный** технический узел (склеивается между файлами)  | `.shared_set`                |
| `...` / `_...` | Анонимный узел (каждое вхождение — отдельный узел)           | `... (* <- concept_set;; *)` |

> **Почему нельзя писать русский текст вместо `system_idtf`:** кириллица вне `[...]` синтаксически запрещена в `scs.g4`. Привычка из старого KBE писать русские имена прямо в `idtf` заставляет экспортёр генерировать технические имена `..node_1`, `..node_2` и лишние связки. Пишите краткий английский код в `system_idtf`, а русские и английские названия храните в `nrel_main_idtf`.

```scs
sc_node_class -> concept_book; lang_ru; lang_en;;
sc_node_non_role_relation -> nrel_main_idtf;;

concept_book
  => nrel_main_idtf:
    [книга] (* <- lang_ru;; *);
    [book] (* <- lang_en;; *);;
```

Так писать нельзя — `sc-builder` остановится с ошибкой синтаксиса:

```scs invalid
планета -> земля;;
```

---

## 6. Как моделировать факты: `->`, `=>` или связка с ролями?

Чтобы не запутаться при переводе русского текста в семантический граф, задайте себе 3 вопроса по порядку:

1. **«Это представитель какого-то класса?»** → Используйте простую дугу принадлежности `->`: `concept_book -> book_clean_code;;`
2. **«Связь ровно между двумя сущностями (A относится к B)?»** → Ставьте бинарную дугу `=>` с **неролевым** отношением `nrel_*`: `book_clean_code => nrel_author: author_martin;;`
3. **«В ситуации участвуют 3+ стороны или у связи есть атрибуты (кто, что, когда)?»** → Заведите локальный узел-связку (`sc_node_tuple`), пометьте её классом ситуации (`nrel_loan -> ..loan_1;;`) и проведите от неё `->` с **ролевыми** отношениями `rrel_*`: `..loan_1 -> rrel_borrower: reader_alex; -> rrel_book: book_clean_code;;`

**Две самые частые ошибки в стрелках таксономии:**

- **Включение классов (`nrel_inclusion*`)** направлено **от более общего понятия к более частному**: «Книга» включает «Учебник» (`concept_book => nrel_inclusion: concept_textbook;;`, или наоборот `concept_textbook <= nrel_inclusion: concept_book;;`).
- **Разбиение (`nrel_subdividing*`)** направлено **от множества-связки `{ ... }` к исходному целому классу**: `concept_book <= nrel_subdividing: { concept_textbook; concept_manual };;`.

Нажмите **«На холст»**, чтобы посмотреть готовую схему с таксономией, бинарным фактом и 3-местной ситуацией:

```scs
sc_node -> reader_alex; book_clean_code; ..book_loan_1; date_2026_10_01;;
sc_node_class -> concept_reader; concept_book; concept_textbook; concept_manual; lang_ru;;
sc_node_tuple -> ..book_loan_1;;
sc_node_non_role_relation -> nrel_main_idtf; nrel_inclusion; nrel_subdividing; nrel_loan;;
sc_node_role_relation -> rrel_borrower; rrel_book; rrel_due_date;;

concept_reader -> reader_alex;;
concept_book -> book_clean_code;;

reader_alex => nrel_main_idtf: [Алексей] (* <- lang_ru;; *);;
book_clean_code => nrel_main_idtf: [Чистый код] (* <- lang_ru;; *);;

concept_book => nrel_inclusion: concept_textbook; concept_manual;;
concept_book <= nrel_subdividing: { concept_textbook; concept_manual };;

nrel_loan -> ..book_loan_1;;
..book_loan_1
  -> rrel_borrower: reader_alex;
  -> rrel_book: book_clean_code;
  -> rrel_due_date: date_2026_10_01;;
```

---

## 7. Пошаговая шпора: как собрать базу знаний с нуля

Любая грамотная база знаний в технологии OSTIS строится из четырёх понятных слоёв:

### Шаг 1. Предметная область (структурная спецификация)

Создайте узел предметной области типа `subject_domain` (внутри своей области или с привязкой к надпредметной через `nrel_private_subject_domain`) и перечислите, что в ней изучается:

- `-> rrel_maximum_studied_object_class:` — главный базовый класс области;
- `-> rrel_not_maximum_studied_object_class:` — все частные понятия внутри неё;
- `-> rrel_explored_relation:` — все отношения (ролевые и неролевые), описанные в области.

### Шаг 2. Теоретико-множественная онтология (окрестность понятия)

Для каждого ключевого класса укажите минимум 4 факта:

1. Имена на языках: `=> nrel_main_idtf: [текст] (* <- lang_ru;; *);;`
2. Место в иерархии: `<= nrel_inclusion:` (надкласс) и `=> nrel_inclusion:` / `nrel_subdividing:` (подклассы).
3. Определение или пояснение: `=> nrel_definition: [Текст] (* <- lang_ru;; *);;` (с дугой `<- lang_ru;;`).
4. Пример экземпляра: `-> rrel_example: конкретный_экземпляр;;`.

### Шаг 3. Паспорт отношения (домены и свойства)

У каждого бинарного отношения (помимо имён) должны быть указаны:

- откуда и куда оно ведёт: `=> nrel_first_domain:`, `=> nrel_second_domain:` и объединение доменов `=> nrel_definitional_domain:`;
- алгебраические свойства (`<- binary_relation`, `<- oriented_relation`, `<- antireflexive_relation`, `<- asymmetric_relation`, при необходимости `<- transitive_relation` или `<- antitransitive_relation`).

### Шаг 4. Конкретные факты и поисковые sc-шаблоны

Конкретные объекты и события оформляются константами, а **поисковый шаблон** — контуром `template_name = [* ... *];;` из переменных (`_x`, `_->`, `_=>`). Обратите внимание на **двойное двоеточие `::`**: оно означает _переменную_ дугу от атрибута к связке внутри шаблона (одиночное `:` ставит постоянную дугу и для переменных связок в шаблоне не подходит!).

Полноценный рабочий пример мини-БЗ (нажмите **«На холст»**):

```scs
sc_node_structure -> subject_domain_of_library; template_find_reader_books;;
sc_node_class ->
  subject_domain;
  binary_relation;
  oriented_relation;
  antireflexive_relation;
  asymmetric_relation;
  concept_book;
  concept_author;
  concept_reader;
  lang_ru;;
sc_node_non_role_relation ->
  nrel_main_idtf;
  nrel_definitional_domain;
  nrel_first_domain;
  nrel_second_domain;
  nrel_combination;
  nrel_reading;;
sc_node_role_relation ->
  rrel_maximum_studied_object_class;
  rrel_not_maximum_studied_object_class;
  rrel_explored_relation;;
sc_node -> book_1; reader_1;;

subject_domain_of_library
  <- subject_domain;
  => nrel_main_idtf: [Предметная область библиотеки] (* <- lang_ru;; *);
  -> rrel_maximum_studied_object_class: concept_book;
  -> rrel_not_maximum_studied_object_class: concept_author; concept_reader;
  -> rrel_explored_relation: nrel_reading;;

nrel_reading
  <- binary_relation;
  <- oriented_relation;
  <- antireflexive_relation;
  <- asymmetric_relation;
  => nrel_main_idtf: [читает*] (* <- lang_ru;; *);
  => nrel_first_domain: concept_reader;
  => nrel_second_domain: concept_book;
  => nrel_definitional_domain: ... (* <= nrel_combination: { concept_reader; concept_book };; *);;

concept_reader -> reader_1;;
concept_book -> book_1;;
reader_1 => nrel_reading: book_1;;

template_find_reader_books = [*
  concept_reader _-> _reader;;
  concept_book _-> _book;;
  _reader _=> nrel_reading:: _book;;
*];;
```

---

## 8. Контуры, `sc-link`, URL, множества и кортежи

- **Текстовые/числовые sc-ссылки:** `[содержимое]` (константа) или `_[содержимое]` (переменная). Если строка начинается с `*`, первый символ экранируется как `\*` (`[\*текст]`), иначе парсер примет это за начало контура `[*`.
- **URL-ссылки:** записываются в двойных кавычках `"https://..."` или `"file://..."`.
- **Контуры (`sc_node_structure`):** задаются блоком `имя = [* ... *];;`. Внутри контура можно писать любые предложения и выносить свойства самого контура наружу.
- **Множества и кортежи:** безымянные множества `{ a; b }` и упорядоченные кортежи `< a; b >` (внутри автоматически размечаются через `rrel_1` и `nrel_basic_sequence`).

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

## 9. Подтверждённые ключевые узлы из `ostis-standard`

Все эти системные идентификаторы сверены напрямую со стандартом `ostis-ai/ostis-standard` — их можно смело использовать в любой базе знаний:

| Категория                      | Ключевые узлы OSTIS 0.10                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Идентификаторы и пояснения     | `nrel_main_idtf`, `nrel_idtf`, `nrel_system_identifier`, `rrel_key_sc_element`, `nrel_sc_text_translation`, `nrel_using_constants`, `rrel_example`, `definition`, `statement`, `lang_ru`, `lang_en`                                                                                                                                                                                                         |
| Теория множеств и отношения    | `nrel_inclusion`, `nrel_strict_inclusion`, `nrel_subdividing`, `nrel_combination`, `nrel_intersection`, `nrel_first_domain`, `nrel_second_domain`, `nrel_definitional_domain`, `nrel_functional_mapping`, `relation`, `binary_relation`, `oriented_relation`, `transitive_relation`, `antitransitive_relation`, `symmetric_relation`, `asymmetric_relation`, `reflexive_relation`, `antireflexive_relation` |
| Предметные области и онтологии | `subject_domain`, `nrel_ontology`, `nrel_private_subject_domain`, `structural_specification`, `theoretic_set_ontology`, `rrel_maximum_studied_object_class`, `rrel_not_maximum_studied_object_class`, `rrel_explored_relation`                                                                                                                                                                              |

---

## 10. Анти-ошибки: чтобы `sc-builder` 0.10 собирал с первого раза

1. **Двойная точка с запятой `;;`** обязательна в конце каждого предложения верхнего уровня и **каждого** предложения внутри `(* ... *)`. Внутри списка целей через `;` точка с запятой одинарная, а в конце списка — `;;`.
2. **Не оставляйте пустые блоки:** `(* *)`, `{}` и `<>` запрещены грамматикой `scs.g4` (пустой контур `[* *]` допустим).
3. **Разделяйте уровни SCs:** префиксный синтаксис `type#name` работает только в тройках 1-го уровня с `|` (`sc_node_class#x | sc_main_arc#a | sc_node#y;;`), но не в предложениях с `->`.
4. **Следите за точкой с запятой внутри `(* ... *)`:** цепочка вида `a (* -> b; -> c;; *);;` невалидна — у каждой внутренней ветки своё `;;`: `a (* -> b;; -> c;; *);;`.
5. **Не используйте устаревшие 0.6-конструкции:** вместо `<>` пишите `?<=>`, вместо `>` — `?=>`, вместо `sc_node_struct` — `sc_node_structure`, вместо `sc_node_not_binary_tuple` — `sc_node_tuple`, вместо `sc_node_norole_relation` — `sc_node_non_role_relation`.

Контрпримеры, которые `sc-builder` отклонит с `ExceptionParseError`:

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
