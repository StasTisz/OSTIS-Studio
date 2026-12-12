# Как устроен OSTIS Studio изнутри

> Архитектурный и алгоритмический учебный гайд по кодовой базе **OSTIS Studio `v0.1.4`** (`112` модулей `src/*.{ts,tsx}`, все `<= 456` LOC, `271` тест, `0` внешних зависимостей в headless-слоях).
>
> Этот документ объясняет не только _где что лежит_, но и _почему система спроектирована именно так_, какие инварианты защищаются компилятором и линтером, и как шаг за шагом работают компилятор SCs, автоукладка Sugiyama, 1:1 SVG-рендеринг и подготовка к живому подключению `sc-server` (Этап 2). Для справочника по синтаксису SCs и типам OSTIS 0.10 см. [`docs/ostis-0.10-spec.md`](ostis-0.10-spec.md).

---

## Содержание

1. [Слои, зависимости и ESLint-барьеры](#1-слои-зависимости-и-eslint-барьеры)
2. [Ядро модели OSTIS 0.10 (`src/core/`)](#2-ядро-модели-ostis-010-srccore)
3. [Компиляторный конвейер SCs (`src/serialization/scs/`)](#3-компиляторный-конвейер-scs-srcserializationscs)
4. [Изоляция legacy GWF (`src/serialization/gwf/`)](#4-изоляция-legacy-gwf-srcserializationgwf)
5. [Графика, SVG 1:1 и автоукладка (`src/rendering/`)](#5-графика-svg-11-и-автоукладка-srcrendering)
6. [Ввод, сторы и подготовка к Этапу 2 (`src/input/`, `src/app/`)](#6-ввод-сторы-и-подготовка-к-этапу-2-srcinput-srcapp)
7. [Контрактная верификация и переход на `sc-machine 0.11`](#7-контрактная-верификация-и-переход-на-sc-machine-011)

---

## 1. Слои, зависимости и ESLint-барьеры

OSTIS Studio построен как **строго ациклический граф слоёв (DAG)** с жёсткой изоляцией предметной области OSTIS 0.10 от браузера, legacy-форматов и сетевого протокола:

```mermaid
flowchart TB
  APP["src/app/<br/>React 19 + Vite UI, documentIoService,<br/>imageExport (браузер / DOM)"]
  INPUT["src/input/<br/>EditorController, сторы, PointerRouter,<br/>жесты, RDP, externalDeltaPlanner (ES2023)"]
  RENDER["src/rendering/<br/>Canvas2DContext, SvgCanvas2DContext,<br/>геометрия, hitTest, Sugiyama layout (ES2023)"]
  SCS["src/serialization/scs/<br/>Лексер, LL(2)-парсер scs.g4, IR,<br/>resolve, humanize, writeScs, layout:v1"]
  GWF["src/serialization/gwf/<br/>Legacy GWF 1.6/2.0 адаптер<br/>(изолированный gwf/types.ts)"]
  XMLTXT["src/serialization/{xml,text}/<br/>XML 1.0 + UTF-8/Windows-1251<br/>(0 импортов из core)"]
  OSTIS["src/ostis/ (Этап 2)<br/>WebSocket-мост ts-sc-client ↔ sc-server"]
  CORE["src/core/<br/>ScType 0.10, ScgDocument, CommandHistory,<br/>ostisBoundary.ts (0 исходящих импортов)"]

  APP --> INPUT
  APP --> RENDER
  APP --> SCS
  APP --> GWF
  APP --> CORE
  INPUT --> RENDER
  INPUT --> CORE
  RENDER --> CORE
  SCS --> CORE
  GWF --> CORE
  GWF --> XMLTXT
  OSTIS -.->|реализует ScMemorySyncPort| CORE
```

### Зачем нужны три конфига TypeScript

Проверка типов разделена на три независимых профиля:

| Конфиг                                          | `lib` / `types`                      | Что проверяет                  | Главный инвариант                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`tsconfig.core.json`](../tsconfig.core.json)   | `["es2023"]`, `types: []`            | Весь `src/`, кроме `src/app/`  | Ни один headless-модуль (`core`, `serialization`, `rendering`, `input`, будущий `ostis`) не может сослаться на `window`, `document`, `HTMLCanvasElement`, `PointerEvent` или Node API. Код переносим в Web Worker, Node.js, Tauri и Capacitor без единой правки. |
| [`tsconfig.tests.json`](../tsconfig.tests.json) | Расширяет `core` + `types: ["node"]` | `src/` (без `app`) + `tests/`  | Тесты используют встроенный `node:test`, `node:assert/strict` и `node:fs` с нативным запуском `.ts` в Node 22 (`erasableSyntaxOnly: true`).                                                                                                                      |
| [`tsconfig.app.json`](../tsconfig.app.json)     | `["es2023", "DOM", "DOM.Iterable"]`  | Весь `src/` + `vite.config.ts` | DOM и React 19 допускаются только в `src/app/`.                                                                                                                                                                                                                  |

Во всех трёх профилях включены `strict: true`, `noUncheckedIndexedAccess: true`, `noFallthroughCasesInSwitch: true`, `verbatimModuleSyntax: true` и `erasableSyntaxOnly: true`.

### 4 статических барьера в [`eslint.config.js`](../eslint.config.js)

Архитектурные границы проверяются автоматически на каждом `npm run lint` и в [`tests/gwf.isolation.test.ts`](../tests/gwf.isolation.test.ts):

1. **`src/core/` полностью замкнут** — запрещены импорты из `serialization`, `rendering`, `input`, `app`, `ostis`, `ide`, `react`, `react-dom`, `ts-sc-client`.
2. **`src/serialization/scs/` не зависит от `gwf` и UI** — нативный кодек OSTIS 0.10 не знает о существовании старого KBE.
3. **`src/serialization/gwf/types.ts` изолирован внутри `gwf/`** — таблицы legacy-типов (`node/const/abstract`, `arc/const/fuz/temp`) нельзя импортировать из любого другого слоя.
4. **`ts-sc-client` зарезервирован строго за `src/ostis/`** — сетевой WebSocket-клиент не сможет проникнуть ни в ядро, ни в React-компоненты, ни в рендер.

Дополнительно `scripts/check-upstream.mjs` принудительно держит жёсткий потолок **`<= 500` LOC** на каждый `.ts`/`.tsx`-файл в `src/`.

---

## 2. Ядро модели OSTIS 0.10 (`src/core/`)

### 2.1. Битовая арифметика `ScType` 0.10

Вся типовая система OSTIS 0.10 описана 16-битными битовыми масками в [`src/core/scTypeConstants.ts`](../src/core/scTypeConstants.ts) и обёрнута в неизменяемый value-object [`ScType`](../src/core/scType.ts), побитово совпадающий с `sc_types.h` из `ostis-ai/sc-machine` и `ts-sc-client@0.5.0` (проверяется тестом [`tests/core.scType.test.ts`](../tests/core.scType.test.ts)):

| Группа битов             | Биты                                                                                                                                                                    | Примеры и особенности OSTIS 0.10                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Базовый класс элемента   | `0x1` (node), `0x4000` (connector), `0x8000` (arc)                                                                                                                      | Узел и коннектор взаимоисключающие; `SC_TYPE_ARC = 0x4000 \| 0x8000`.                                                               |
| Вид коннектора           | `0x4` (common edge), `0x8` (common arc), `0x10` (membership arc)                                                                                                        | Не более одного бита; `common_edge` запрещён с битом `0x8000`.                                                                      |
| Константность            | `0x20` (`const`), `0x40` (`var`)                                                                                                                                        | Взаимоисключающие; `0` означает неопределённую константность (`?->`, `Node`).                                                       |
| Оси дуги принадлежности  | `0x80` (`pos`), `0x100` (`neg`), `0x200` (`fuz`), `0x400` (`temp`), `0x800` (`perm`), `0x1000` (`actual`), `0x2000` (`inactual`)                                        | В OSTIS 0.10 **нечёткая дуга `fuz` несовместима** с `pos/neg`, `temp/perm` и `actual/inactual` (проверяется в `isValidScTypeBits`). |
| Подтипы узла и `sc-link` | `0x2` (`node_link`), `0x80` (`tuple`), `0x100` (`structure`), `0x200` (`role`), `0x400` (`non_role`), `0x800` (`class`), `0x1000` (`superclass`), `0x2000` (`material`) | `sc_link` (`0x3`) совместим **только** с `general` и `class` (`sc_link_class = 0x803`).                                             |

Ключевые операции ядра:

- **`ScType.isExtendableTo(newType)`** ([`src/core/scType.ts`](../src/core/scType.ts)) — реализует точный предикат уточнения типа из `sc-machine` (можно специализировать `Node -> ConstNode -> ConstNodeClass`, но нельзя менять `const` на `var` или `pos` на `neg`).
- **`syncNodeLinkBit(scType, hasContent, coerceIncompatible)`** ([`src/core/types.ts`](../src/core/types.ts)) — синхронизирует бит `0x2` (`SC_TYPE_NODE_LINK`) при появлении/очистке контента узла. В интерактивном режиме (`coerceIncompatible = true`) несовместимый подтип (например, `ConstNodeRole`) мягко приводится к `ConstNodeLink`, чтобы `sc-builder` никогда не получил невалидный `sc_node_role_relation` на `sc-link`.
- **`decomposeNodeScType` / `decomposeConnectorScType`** — единственная точка распаковки 16-битной маски в ортогональные оси для рендерера, палитр и SCs-экспорта.

### 2.2. `ScgDocument` и очищенные границы в [`src/core/model.ts`](../src/core/model.ts)

`ScgDocument` хранит плоский `Map<string, ScgElement>` в порядке добавления. Все координаты (`pos`, `points`) всегда заданы в **глобальных координатах сцены** — вложенность в контур выражается только через `parentId` (`'0'` = `NO_PARENT` на корневом уровне). Это упрощает геометрию, hit-test и перетаскивание контуров.

В `v0.1.4` из `src/core/model.ts` устранены утечки внешних слоёв:

- `ByteEncodingName` переехал в [`src/serialization/text/encoding.ts`](../src/serialization/text/encoding.ts) (теперь `encoding.ts` имеет `0` импортов из `core/`).
- Поле `inferredScType` (эвристический значок узла по префиксу `nrel_`/`rrel_`/`concept_`, который **никогда** не подменяет истинный `scType`) инкапсулировано за хелперами `getEffectiveScType`, `getInferredScType`, `hasInferredScType`, `setInferredScType`, `clearInferredScType`, `copyInferredScType`.
- Legacy-подсказки сериализаторов хранятся в непрозрачном словаре `extra` по соглашению суффикса `LEGACY_TYPE_HINT_SUFFIX = ':legacyType'` и управляются обобщёнными хелперами `hasLegacyTypeHint`, `clearLegacyFormatHints`, `restoreLegacyFormatHints` — в `semanticCommands.ts` нет ни одного упоминания GWF.
- Чтение отображаемых имён вынесено в read-only резолвер `buildDisplayLabelResolver` (приоритет: собственный `mainIdtfs[preferredLang]` → `lang_ru` → `lang_en` → цепочка `visualAliasOfId` → наследование `mainIdtfs` по совпадению `systemIdtf` из корневых объявлений → `systemIdtf`).

### 2.3. Паттерн Command, coalescing и `CommandHistory`

Любая мутация документа обязана проходить через [`CommandHistory`](../src/core/history.ts) и реализацию [`ScgCommand`](../src/core/history.ts):

- **Изоляция снимков:** [`cloneElement`](../src/core/history.ts) делает глубокую копию элемента на чистом ES2023, поэтому команды `AddElementCommand` и `RemoveElementCommand` не разделяют изменяемые массивы `points` или словари `mainIdtfs`.
- **Атомарный откат (`CompositeCommand`):** при исключении на `i`-й подкоманде автоматически выполняются `undo()` в обратном порядке от `i - 1` до `0` — документ никогда не остаётся в полуразрушенном состоянии.
- **Слияние (Coalescing) через `mergeWith(next)`:** непрерывное перетаскивание (`MoveElementCommand`, `MoveElementsCommand`, `MoveVertexCommand`), редактирование формы (`SetPointsCommand`) и набор текста в полях инспектора (`SetSystemIdtfCommand`, `SetMainIdtfCommand`, `SetContentCommand`) передают общий сессионный `mergeKey`. `CommandHistory.execute()` схлопывает последовательные шаги в одну запись undo-стека, сохраняя исходное значение до _первого_ шага серии.
- **Каскадное удаление ([`createDeleteCommand`](../src/core/commands/deleteCommand.ts)):** собирает транзитивное замыкание удаляемых шин и инцидентных пар, перепривязывает осиротевшие элементы удалённого контура к ближайшему выжившему предку и удаляет элементы в безопасном порядке зависимостей `pair -> bus -> node -> contour`.

### 2.4. Антикоррупционная граница Этапа 2 ([`src/core/ostisBoundary.ts`](../src/core/ostisBoundary.ts))

Графический `ScgDocument` содержит вещи, которых **не существует в `sc-memory`**: визуальные клоны узлов (`visualAliasOfId`), графические шины (`ScgBus`), координаты, изгибы дуг и эвристику `inferredScType`.

Функция **`projectDocumentSemantics(doc)`** переводит графический документ в чистую семантическую проекцию `SemanticDocumentProjection`:

1. Схлопывает любые цепочки и даже циклы `visualAliasOfId` (детерминированно выбирая минимальный `id` в цикле) в один канонический узел со списком `visualAliasIds`.
2. Удаляет чисто графические шины `ScgBus`, строя `busOwnerByBusId` и перенаправляя `beginId`/`endId` всех пар прямо на канонический узел-владелец.
3. Присваивает контурам канонический `CONTOUR_SC_TYPE` (`ConstNodeStructure`) и нормализует битые `parentId` к `NO_PARENT`.
4. Передаёт строго канонический `el.scType` (игнорируя `inferredScType`).

Функция **`computeSemanticDelta(previous, current)`** строит минимальный детерминированный `ScMemoryDelta` (`created`, `updated`, `deletedIds`), полностью игнорируя чисто графические сдвиги координат, изгибы и шины.

---

## 3. Компиляторный конвейер SCs (`src/serialization/scs/`)

SCs-подсистема реализована как полноценный двунаправленный компилятор строго по официальной ANTLR-грамматике [`standards/scs-grammar/scs.g4`](../standards/scs-grammar/scs.g4) (105 активных + 8 устаревших коннекторов, без регулярных костылей):

```mermaid
flowchart LR
  subgraph READ["Чтение SCs → SCg (readScs)"]
    direction LR
    S1["SCs текст"] --> L1["layoutSchema.ts<br/>extractScsLayoutBlock"]
    S1 --> LEX["lexer.ts<br/>ScsScanner (maximal munch)"]
    LEX --> PAR["parser.ts + parserSemantics.ts<br/>LL(2) по scs.g4 + folding sc_node_*"]
    PAR --> IR["ir.ts<br/>ScsIr"]
    IR --> BLD["builder.ts + builderFolding.ts<br/>+ builderAliasing.ts"]
    BLD --> LIM["layoutImport.ts<br/>+ layoutImportKeys.ts"]
    L1 -.-> LIM
    LIM --> DOC1["ScgDocument"]
  end

  subgraph WRITE["Запись SCg → SCs (writeScs)"]
    direction LR
    DOC2["ScgDocument"] --> RES["resolve.ts + resolveNames.ts<br/>+ resolvePatterns.ts + standardKeynodes.ts"]
    RES --> HUM["humanize.ts<br/>+ humanizeSubordinates.ts"]
    HUM --> FMT["write.ts + writeFormat.ts"]
    HUM --> LEXP["layoutExport.ts"]
    FMT --> S2["SCs текст +<br/>/* @ostis-studio-layout:v1 ... */"]
    LEXP -.-> S2
  end
```

### 3.1. Пайплайн чтения (`readScs`)

1. **Лексер ([`lexer.ts`](../src/serialization/scs/lexer.ts)):** класс `ScsScanner` сканирует комментарии (`//`, `/* ... */`), границы контуров (`[*`, `*]`) и внутренних блоков (`(*`, `*)`), контент `sc-link` (`[...]`, `_[...]`, неэкранированный `![...]!`), URL-литералы (`"..."`), атрибуты (`:` / `::`), `@alias` и `ID_SYSTEM` (`[a-zA-Z0-9_.]`). Коннекторы распознаются по правилу **maximal munch** из отсортированного по убыванию длины массива `SCS_ALL_CONNECTORS_BY_LENGTH` ([`connectorTable.ts`](../src/serialization/scs/connectorTable.ts)), чтобы длинные токены вроде `_~|>` никогда не распадались на короткие префиксы.
2. **LL(2)-парсер и семантика ([`parser.ts`](../src/serialization/scs/parser.ts), [`parserSemantics.ts`](../src/serialization/scs/parserSemantics.ts)):** рекурсивный спуск покрывает уровни 1–4 SCs: `sentence_lvl1` (`sc_node#a | sc_arc_main#e | sc_node#b;;`), `sentence_lvl_common` с цепочками `;`, присваивания (`x = [* ... *]`, `x = [...]`), множества `{ a; rrel_1: b }`, вложенные `(* ... *)` и ссылки на пары через `@alias`.
   - **Сворачивание структурных ключевых узлов (`sc_node_*`):** `ParserSemantics.emitTriple` распознаёт декларации типов (`sc_node_class -> X;;`, `X <- sc_node_tuple;;`, `sc_link_class -> [text];;`) как на верхнем уровне, так и **внутри вложенных блоков `(* ... *)` на анонимных узлах `...`** (исправлено в `v0.1.4` по реальному `ostis-metasystem-components-specification.scs`), накапливая `ScType` в `declaredTypesByScope`, `linkDeclaredScType` и `anonDeclaredScType`. Если же зарезервированный ключевой узел сам является объектом метаописания (например, имеет `nrel_main_idtf` или нестандартный коннектор), парсер не теряет его, а сохраняет явным узлом.
3. **Промежуточное представление ([`ir.ts`](../src/serialization/scs/ir.ts)):** `ScsIr` фиксирует _что написано в тексте_ (триплеты `IrTriple`, контуры `IrContour`, именованные ссылки, декларации типов) до принятия каких-либо графических решений.
4. **Построение документа ([`builder.ts`](../src/serialization/scs/builder.ts), [`builderFolding.ts`](../src/serialization/scs/builderFolding.ts), [`builderAliasing.ts`](../src/serialization/scs/builderAliasing.ts)):**
   - `analyzeFoldableMainIdtfs` сворачивает чистые конструкции `X => nrel_main_idtf: [Имя] (* <- lang_ru;; *);;` прямо в `element.mainIdtfs['lang_ru']`, убирая по 4–5 служебных элементов на каждую подпись (отключается в режиме «Подробный импорт» или при наличии ссылок, явно сохранённых в `@ostis-studio-layout:v1`).
   - `splitSemanticHubAliases` клонирует высокостепенные служебные узлы-классификаторы (`lang_ru`, `rrel_1`, `nrel_inclusion` и т.п.) рядом с их стрелками через `visualAliasOfId`, избавляя SCg-схему от «спагетти».
   - `attachHubBuses` создаёт вертикальные `ScgBus`-шины для узлов-хабов с веером `>= 6` исходящих рёбер в одном скоупе (отключается при восстановлении сохранённого layout).

### 3.2. Пайплайн записи (`writeScs`)

1. **Семантическое разрешение ([`resolve.ts`](../src/serialization/scs/resolve.ts), [`resolveNames.ts`](../src/serialization/scs/resolveNames.ts), [`resolvePatterns.ts`](../src/serialization/scs/resolvePatterns.ts)):**
   - Опционально сопоставляет русские/английские подписи стандартных узлов с эталонными ключевыми узлами `ostis-standard` ([`standardKeynodes.ts`](../src/serialization/scs/standardKeynodes.ts)).
   - Схлопывает визуальные клоны (`buildCanonicalNodeMap`), разрубает циклы `parentId` контуров (`resolveScopes`), генерирует уникальные локальные SCs-имена (`..node_N` / `.._node_N` / `..contour_N`) и проверяет соответствие константности и префикса `_`.
   - Разрешает концы пар сквозь шины (`bus -> owner`), сворачивает дуги принадлежности, ведущие _на другую пару_, в уровень-4 атрибуты (`attr:` для `ConstPermPosArc`, `attr::` для `VarPermPosArc`), дедуплицирует параллельные пары и топологически сортирует пары-на-парах через [`topoSort`](../src/core/graph.ts), назначая `@pair_N` тем парам, на которые ссылаются другие пары или у которых есть `mainIdtfs`.
2. **Гуманизация ([`humanize.ts`](../src/serialization/scs/humanize.ts), [`humanizeSubordinates.ts`](../src/serialization/scs/humanizeSubordinates.ts)):** выполняет 4 последовательных прохода, превращая плоский граф в идиоматичный SCs 0.10:
   - _Pass 1 (`inlineAnonymousLinks`):_ встраивает одноразовые анонимные `sc-link` с языковыми тегами прямо в `=> nrel_main_idtf: [...] (* <- lang_ru;; *)`.
   - _Pass 2 (`inlineAnonymousSets`):_ сворачивает анонимные кортежи/множества в фигурные скобки `{ rrel_1: a; rrel_2: b }` (с проверкой отсутствия циклов и обращением коннектора при необходимости).
   - _Pass 3 (`inlineAnonymousHelpers`):_ сворачивает анонимные вспомогательные узлы в `... (* ... *)`.
   - _Pass 4 (`foldNamedSubordinateBlocks`):_ вкладывает подчинённые именованные узлы (например, спецификации и вложенные пояснения) в `name (* ... *)`, гарантируя ацикличность через `isCycleIfInlined`.
3. **Форматирование ([`write.ts`](../src/serialization/scs/write.ts), [`writeFormat.ts`](../src/serialization/scs/writeFormat.ts)):** группирует предикаты одного субъекта по заголовку с каноническим приоритетом (`<-` тип → `=> nrel_main_idtf:` → `=> nrel_idtf:` → остальные), экранирует ведущий `*` внутри `[...]` как `\*` (чтобы `sc-machine` не спутал `[*` со стартом контура) и никогда не эмитирует `sc_node_*` на `sc-link`.

### 3.3. Неразрушающий визуальный блок `@ostis-studio-layout:v1`

Чтобы `.scs`-файл оставался **на 100% валидным для `sc-builder`** и при этом сохранял ручную расстановку узлов, изгибы дуг, шины, контуры и визуальные клоны, [`layoutExport.ts`](../src/serialization/scs/layoutExport.ts) и [`layoutSchema.ts`](../src/serialization/scs/layoutSchema.ts) добавляют в конец файла однострочный блочный комментарий:

```scs
/* @ostis-studio-layout:v1 {"version":1,"foldMainIdtf":true,"nodes":{...},"contours":{...},"buses":[...],"edges":{...}} */
```

- Ключи элементов **семантические**, а не числовые `id`: `scope::systemIdtf`, хеш контента `link:t:c:<fnv1a>` для ссылок, хеш членов `set:<fnv1a>` для анонимных множеств, хеш окружения `anon:0x...:<fnv1a>` для анонимных узлов, и сигнатура `scope|src|dst|0xtype|attrs|occ` для рёбер.
- Любой `*/` внутри JSON экранируется как `*\/`, поэтому блочный комментарий никогда не разрывается преждевременно.
- При чтении [`layoutImport.ts`](../src/serialization/scs/layoutImport.ts) восстанавливает сохранённые элементы и возвращает `restoredIds`, а новые элементы (если `.scs` правили вручную в текстовом редакторе) бережно доукладываются инкрементальным алгоритмом (`layoutIncremental`) без сдвига сохранённых координат.

---

## 4. Изоляция legacy GWF (`src/serialization/gwf/`)

Файлы старого редактора KBE (`.gwf` версий `1.6` и `2.0`) изолированы строго на границе ввода-вывода:

- **Кодировки без костылей ([`src/serialization/text/encoding.ts`](../src/serialization/text/encoding.ts)):** GWF почти всегда записан в **Windows-1251**, причём браузерный/Node `TextEncoder` не умеет кодировать CP1251. Модуль содержит автономную таблицу преобразования CP1251 (`WINDOWS_1251`) и строгий `UTF_8` (отвергающий одиночные суррогаты), а `decodeXmlBytes` определяет кодировку в том же порядке, что и Qt `QDomDocument` (BOM → `<?xml encoding="..."?>` → UTF-8). При этом модуль имеет **0 импортов из `src/core/`**.
- **Собственный XML 1.0 кодек ([`src/serialization/xml/xml.ts`](../src/serialization/xml/xml.ts)):** без DOM и без зависимостей разбирает теги, CDATA, сущности и порядок атрибутов, а `stripInvalidXmlChars` отфильтровывает запрещённые в XML 1.0 управляющие коды.
- **Таблица типов и метаданные ([`gwf/types.ts`](../src/serialization/gwf/types.ts), [`gwf/format.ts`](../src/serialization/gwf/format.ts), [`gwf/read.ts`](../src/serialization/gwf/read.ts), [`gwf/write.ts`](../src/serialization/gwf/write.ts)):**
  - Маппит legacy-строки KBE (`node/const/abstract` → `ConstNodeSuperclass`, 4-сегментные GWF 2.0 `node/const/perm/struct`, `/membership` и `/accessory` дуги) в канонические 16-битные `ScType` 0.10.
  - Временные нечёткие дуги (`arc/const/fuz/temp`), удалённые из OSTIS 0.10, читаются как `ConstFuzArc` с предупреждением и сохраняют подсказку `extra['gwf:legacyType']` для точного обратного сохранения в GWF (при ручной смене типа пары команда `SetPairTypeCommand` очищает `*:legacyType` через обобщённый хелпер `core/model.ts`).
  - Шины `<bus owner="...">` сохраняют привязку дуг к `id` шины в `ScgDocument`, но при экспорте в SCs или в `ostisBoundary.ts` автоматически проецируются на узел-владелец (`bus -> owner`).
  - Нераспознанные атрибуты `<node>`/`<content>` бережно сохраняются в `extra` (префиксы `gwf:` и `content/`), не засоряя семантическую модель `ScgNode`.

---

## 5. Графика, SVG 1:1 и автоукладка (`src/rendering/`)

### 5.1. Единый `Canvas2DContext` и 1:1 SVG/PNG экспорт

В основе рендеринга лежит принцип инверсии зависимостей (DIP): весь SCg-алфавит рисует в абстрактный интерфейс [`Canvas2DContext`](../src/rendering/canvas.ts), не знающий про DOM:

```mermaid
flowchart LR
  DOC["ScgDocument + SceneGeometry<br/>+ Viewport + RenderTheme"] --> RS["renderScene()<br/>src/rendering/renderer.ts"]
  RS --> GLYPHS["nodeGlyphs.ts + connectorGlyphs.ts<br/>(единый код отрисовки SCg)"]
  GLYPHS --> IFACE["«interface» Canvas2DContext<br/>src/rendering/canvas.ts"]
  IFACE -.-> LIVE["Browser CanvasRenderingContext2D<br/>wrapCanvas2DContext() → ScgCanvas.tsx"]
  IFACE -.-> PNG["Offscreen HiDPI Canvas (до 4x)<br/>exportSceneToPngBlob() → PNG Blob"]
  IFACE -.-> SVG["SvgCanvas2DContext (ES2023)<br/>renderSceneToSvg() → SVG XML"]
```

Ключевые детали 1:1 паритета:

- **[`SvgCanvas2DContext`](../src/rendering/svgContext.ts):** воспроизводит стек аффинных матриц (`save`/`restore`/`translate`/`rotate`/`scale`/`setTransform`), пути, штриховку `stroke-dasharray`, `<defs><clipPath>`, `<image href="data:...">` для встроенных картинок в `sc-link`, и **разбивает полные 360° окружности на две дуги по 180°**, потому что в SVG одиночная команда `A` с совпадающими началом и концом вырождается в пустой путь.
- **Геометрия `dot = segmentIndex + t` ([`primitives.ts`](../src/rendering/primitives.ts), [`geometry.ts`](../src/rendering/geometry.ts)):** точка крепления дуги на другой дуге, шине или контуре кодируется одним числом (`floor(dot)` = индекс сегмента полилинии, дробная часть `t ∈ [0..1]` = позиция на сегменте). `buildSceneGeometry` разрешает полилинии всех пар в топологическом порядке (`topoSort`), так что дуги, привязанные к другим дугам, всегда опираются на уже вычисленную геометрию.
- **Экспортные границы ([`exportSvg.ts`](../src/rendering/exportSvg.ts), [`src/app/imageExport.ts`](../src/app/imageExport.ts)):** `computeExportBounds` учитывает не только узлы/контуры/изгибы, но и ширину подписей (через `measureText` браузера), `sc-link` карточки и исключает `hiddenIds` (скрытые дубли словарных узлов). PNG-экспорт предзагружает встроенные `image/*` через `CanvasImageCache.preload()` и безопасно ограничивает разрешение (`<= 12288px` по стороне и `<= 80 000 000` пикселей).

### 5.2. Пошаговый разбор алгоритма автоукладки (`src/rendering/layout/`)

Точка входа — [`computeScgLayout` / `layoutScgDocument`](../src/rendering/layout/index.ts). Контуры обрабатываются **снизу вверх (bottom-up)** по `scopeOrder` (сначала самые глубокие вложенные контуры, в конце корень `NO_PARENT`): когда родительский скоуп раскладывает граф, каждый дочерний контур уже имеет точный прямоугольный размер (`contourBoxes`) и участвует в слоях как единый макроузел.

```mermaid
flowchart TD
  START["Скоуп (bottom-up: глубокие контуры → корень)"] --> SAT["1. extractSatellites (satellites.ts)<br/>Отделяем атрибуты рёбер (nrel/rrel) и теги ссылок (lang_*)"]
  SAT --> PG["2. buildPrimaryGraph + splitIntoComponents (primaryGraph.ts)<br/>Первичные узлы + дочерние контуры, разбиение на компоненты"]
  PG --> SUG["3. layoutComponentSugiyama (sugiyama.ts)<br/>DFS-разрыв циклов → longest-path слои → leafGrid → dummy →<br/>crossing minimization → X/Y выравнивание → распаковка"]
  SUG --> BUS["4. routeComponentBuses (buses.ts)<br/>Вертикальные стволы шин + равномерные порты дуг"]
  BUS --> ROUT["5. routeEdges (components.ts)<br/>Самопетли, dummy-коридоры, обратные дуги, веер параллельных пар"]
  ROUT --> SPLACE["6. placeLinkTags2D + placeAndResolveSatellites (bounds.ts)<br/>2D-поиск свободных ярусов без пересечения рёбер и коробок"]
  SPLACE --> PACK["7. packComponents + fitContourBox (packing.ts)<br/>2D полки (aspect ~1.55:1) + нижняя полоса одиночек + обрезка контура"]
  PACK --> NEXT{"Есть ещё скоуп выше?"}
  NEXT -->|Да| START
  NEXT -->|Нет| DONE["LayoutSnapshot (или layoutIncremental для pinnedIds)"]
```

Что происходит внутри ключевых шагов:

1. **Извлечение спутников ([`satellites.ts`](../src/rendering/layout/satellites.ts)):** узлы степени 1 без шин и без видимого контента, чья единственная дуга указывает _на пару_ (атрибуты `rrel_1`, `nrel_main_idtf`) или на видимый `sc-link` (`lang_ru`, `lang_en`), выводятся из основного графа. Иначе они искажали бы ранги Sugiyama и раздували слои.
2. **Разрыв циклов и слои Sugiyama ([`sugiyama.ts`](../src/rendering/layout/sugiyama.ts)):**
   - Детерминированный DFS (сначала источники `inDegree === 0`, затем по убыванию `outDegree - inDegree`) помечает обратные дуги (`backEdgeIds`), получая DAG.
   - Присвоение слоёв идёт по алгоритму **longest-path** слева направо, затем узлы подтягиваются ближе к целевым слоям, не нарушая строгого порядка дуг.
3. **Сворачивание веерных листьев ([`leafGrid.ts`](../src/rendering/layout/leafGrid.ts)):** если у родителя больше `LEAF_FANOUT_THRESHOLD = 6` однородных листьев (или `> 32` для владельца шины), они временно заменяются на один многоколоночный макроузел `LeafGridSpec` (до `6` подколонок). Это предотвращает превращение широких онтологий в нечитаемые вертикальные «столбы» длиной в десятки тысяч пикселей. После расстановки макроузел распаковывается (`unpackLeafGrids`) с аккуратными горизонтальными коридорами к внешним подколонкам.
4. **Dummy-узлы и минимизация пересечений ([`dummyRouting.ts`](../src/rendering/layout/dummyRouting.ts), [`crossing.ts`](../src/rendering/layout/crossing.ts)):**
   - Длинные прямые рёбра (`layer[to] - layer[from] > 1`) разбиваются на цепочки фиктивных узлов `DUMMY_PREFIX`, резервируя свободные от препятствий коридоры в промежуточных слоях.
   - `minimizeCrossings` выполняет 16 чередующихся проходов вперёд/назад по методу **barycenter** с локальными соседними перестановками (adjacent swap). Точное число пересечений между двумя слоями считается **деревом Фенвика (BIT) за `O(E log |lower|)`**.
   - Координаты `X` учитывают реальные габариты подписей и `sc-link` карточек каждого столбца, а `Y` выравниваются симметричной медианой с двусторонней компакцией. Из цепочек dummy-узлов извлекаются сглаженные полилинии с удалением коллинеарных точек; обратные дуги уводятся в периметровые коридоры над/под компонентой, а рёбра внутри одного слоя — боковыми дугами.
5. **Авто-шины ([`buses.ts`](../src/rendering/layout/buses.ts)):** для каждого узла с `ScgBus` вычисляется вертикальный ствол от узла до крайнего подключённого соседа, а порты `beginDot`/`endDot` инцидентных дуг равномерно распределяются вдоль ствола с минимальным шагом `16px`.
6. **2D-размещение спутников ([`bounds.ts`](../src/rendering/layout/bounds.ts)):** каждый атрибут ребра пробует набор кандидатов по 4 ярусам расстояний (`40`, `72`, `104`, `136` px) по обе стороны от сегмента хост-дуги и оценивает штраф за наложение прямоугольников (`boxesOverlap`), пересечение со стволами рёбер (`boxIntersectsSegment`) и пересечение стрелок (`segmentsStrictlyIntersect`), выбирая минимально конфликтную точку.
7. **Упаковка компонент и контуров ([`packing.ts`](../src/rendering/layout/packing.ts)):** несвязные компоненты и дочерние контуры укладываются алгоритмом **best-fit 2D shelves** с подбором ширины ряда под целевое соотношение сторон `~1.55:1`. Изолированные одиночные узлы-декларации складываются в компактную многоколоночную полосу внизу. `fitContourBox` оборачивает прямоугольник контура с учётом всех узлов, вложенных контуров, изгибов дуг и стволов шин.
8. **Инкрементальная доукладка ([`incremental.ts`](../src/rendering/layout/incremental.ts)):** когда передан непустой `options.pinnedIds` (например, после `readScs` с блоком `@ostis-studio-layout:v1`, когда часть элементов добавлена вручную в SCs), закреплённые элементы не сдвигаются ни на пиксель. Новые спутники привязываются к уже стоящим рёбрам, а свободный подграф раскладывается во временном документе и аккуратно пристраивается рядом с существующей композицией.

---

## 6. Ввод, сторы и подготовка к Этапу 2 (`src/input/`, `src/app/`)

### 6.1. Модульный `EditorController`

В `v0.1.4` монолитный контроллер (`447` LOC) декомпозирован в тонкий фасад [`EditorController`](../src/input/controller.ts) (`260` LOC) над 5 специализированными headless-коллабораторами:

```mermaid
flowchart TB
  UI["src/app/<br/>ScgCanvas / TopBar / InspectorPanel / App"]
  CTRL["EditorController (Facade)<br/>src/input/controller.ts"]
  SESS["DocumentSessionStore<br/>ScgDocument + CommandHistory +<br/>revision + ScAddr↔id + applyExternalDelta"]
  SEL["SelectionStore<br/>selectedIds + hoveredId"]
  VP["ViewportStore<br/>Viewport + surface size"]
  GEO["GeometryCache<br/>revision-keyed SceneGeometry"]
  PR["PointerRouter<br/>Palm Rejection + hover + TouchTracker<br/>→ toolGestures.ts / toolFinishers.ts"]
  KB["keyboard.ts<br/>хоткеи, Space-pan, Undo/Redo"]
  PLAN["externalDeltaPlanner.ts<br/>+ externalDeltaCreate.ts + Helpers"]
  OSTIS["Этап 2: src/ostis/<br/>ScMemorySyncPort (ts-sc-client)"]

  UI --> CTRL
  CTRL --> SESS
  CTRL --> SEL
  CTRL --> VP
  CTRL --> GEO
  CTRL --> PR
  CTRL --> KB
  SESS --> PLAN
  OSTIS -.->|"bindScAddrs() / applyExternalDelta()"| CTRL
```

Ключевые механизмы ввода:

- **Стилус и Palm Rejection ([`pointerRouter.ts`](../src/input/pointerRouter.ts)):** когда активен `pointerType === 'pen'`, все `touch`-события игнорируются; если стилус касается экрана во время незавершённого тач-жеста, `TouchTracker` мгновенно сбрасывается.
- **Мультитач ([`touch.ts`](../src/input/touch.ts)):** 1 палец панорамирует или рисует (зависит от `TouchMode`), 2 пальца выполняют pinch-zoom с одновременным панорамированием, короткий тап 2 пальцами вызывает `undo()`, 3 пальцами — `redo()`.
- **Упрощение штрихов ([`simplify.ts`](../src/input/simplify.ts)):** алгоритм **Рамера–Дугласа–Пекера (RDP)** очищает высокочастотные `coalesced`-точки стилуса в аккуратные изгибы пар (`extractPairBendPoints`), ломаные шин (`simplifyPolyline`) и замкнутые полигоны контуров (`simplifyClosedPolygon`).
- **Слой `src/app/`:** бизнес-логика открытия/сохранения `.scs`/`.gwf` и выбора опций автоукладки вынесена из React-хука [`useDocumentIO.ts`](../src/app/useDocumentIO.ts) в чистый тестируемый сервис [`documentIoService.ts`](../src/app/documentIoService.ts) (покрыт юнит-тестами без DOM в [`tests/app.documentIoService.test.ts`](../tests/app.documentIoService.test.ts)). Меню [`TopBar.tsx`](../src/app/TopBar.tsx) и [`InspectorPanel.tsx`](../src/app/InspectorPanel.tsx) разбиты на компактные подкомпоненты (`TopBarFileMenu`, `TopBarViewMenu`, `NodeInspectorSection`, `PairInspectorSection`, `ContourBusInspectorSection`, `InspectorIdtfSection`).

### 6.2. Как подключится Этап 2 (`src/ostis/` + `sc-server`)

Инфраструктура для двусторонней live-синхронизации с `sc-server` уже встроена в `core` и `input` без единого импорта `ts-sc-client`:

1. **Исходящий поток (Studio → `sc-server`):** на изменение `controller.getRevision()` будущий мост `src/ostis/` вызывает `projectDocumentSemantics(doc)` и `computeSemanticDelta(prevProj, nextProj)`, отправляет дельту через реализацию [`ScMemorySyncPort`](../src/core/ostisBoundary.ts) (`create_elements`, `delete_elements`, `content`, `keynodes`) и возвращает выданные сервером адреса в `controller.bindScAddrs(report.assignedAddrs)`.
2. **Входящий поток (`sc-server` `ScEvent` → Studio):** серверное событие преобразуется в `ScMemoryDelta` и передаётся в `controller.applyExternalDelta(delta)` (по умолчанию `recordInHistory: false`, чтобы внешние события не затирали локальный стек Undo пользователя, но при этом увеличивают `revision` и перестраивают `GeometryCache` и `ScAddr`-индекс).
3. **4-фазный планировщик ([`externalDeltaPlanner.ts`](../src/input/externalDeltaPlanner.ts)):** переводит `ScMemoryDelta` в единый атомарный `CompositeCommand` из стандартных команд `core/commands`:
   - _Фаза 1 (Pre-delete):_ удаляет элементы, которые меняют `kind` при замене с тем же `id`.
   - _Фаза 2 (Create, [`externalDeltaCreate.ts`](../src/input/externalDeltaCreate.ts)):_ добавляет контуры в топологическом порядке «родитель до ребёнка», затем узлы (валидируя 16-битный `scType`), затем пары итеративно (поддерживая пары-на-парах).
   - _Фаза 3 (Update):_ обновляет `scType`, `systemIdtf`, `mainIdtfs`, контент, `scAddr` (с 1-к-1 вытеснением конфликтующих владельцев через `ScAddrClaimTracker`), переподключает пары и выполняет циклобезопасные перестановки иерархии контуров (`planContourParentCommands`, поддерживает даже инверсию `c1 <-> c2`).
   - _Фаза 4 (Post-delete):_ вычисляет каскадное удаление (`visualAliasOfId`-клонов, шин и пар с удалёнными концами) и безопасно перепривязывает выживших детей удалённых контуров.

---

## 7. Контрактная верификация и переход на `sc-machine 0.11`

OSTIS Studio придерживается принципа **Zero-Backend-Fork**: редактор никогда не форкает C++ `sc-machine`, а постоянно доказывает совместимость с реальным upstream `sc-builder`.

### 7.1. Единый источник истины

- **[`standards/upstream.lock.json`](../standards/upstream.lock.json)** фиксирует:
  - базовый Docker-образ (`"scMachineImage": "ostis/sc-machine:0.10.2"`, совпадающий с `ostis-ai/ostis-metasystem/docker-compose.yaml`);
  - коммит и SHA-256 официальной грамматики `standards/scs-grammar/scs.g4` (`105` активных + `8` deprecated коннекторов);
  - закреплённые коммиты `ostis-ai/ostis-metasystem`, `ostis-ai/ims.ostis.kb` и `ostis-ai/ostis-standard`.
- **[`standards/keynodes.lock.json`](../standards/keynodes.lock.json)** — компактный зафиксированный в git реестр канонических ключевых узлов (`ostisStandard`, `componentManager`, `scMachineActionsAndEvents` для Этапа 2). Благодаря ему [`tests/scs.strict-grammar.test.ts`](../tests/scs.strict-grammar.test.ts) проверяет `STANDARD_KEYNODE_SYSTEM_IDS` **безусловно в каждом CI-прогоне**, а не только при локально склонированном `ostis-standard`.
- **[`docker/docker-compose.ostis.yml`](../docker/docker-compose.ostis.yml)** и оба скрипта проверки читают образ из `upstream.lock.json` с возможностью переопределения через переменную окружения `SC_MACHINE_IMAGE`.

### 7.2. Двухуровневый CI-контракт ([`.github/workflows/upstream-contract.yml`](../.github/workflows/upstream-contract.yml))

1. **Быстрый гейт (`sc-builder-contract` / [`scripts/check-upstream.mjs`](../scripts/check-upstream.mjs)):** запускается на каждый релевантный `push` / `pull_request`.
   - Проверяет потолок `<= 500 LOC` по всему `src/`.
   - Прогоняет `npm run check` (все 3 `tsc`, `eslint`, `prettier`, все `41` тестовый файл, включая golden-снимки).
   - Экспортирует **28 SCs-фикстур** (встроенные примеры, legacy GWF, блоки из `docs/ostis-0.10-spec.md`, выходы с `@ostis-studio-layout:v1`, `mapStandardKeynodes: true`, реальные фикстуры `standards/metasystem-samples/`, синтетический стресс-тест всех 105 коннекторов) и компилирует каждую реальным `/sc-machine/build/Release/bin/sc-builder --clear` в Docker + проверяет 2 негативных теста (которые `sc-builder` _обязан_ отвергнуть).
2. **Тяжёлый корпусный гейт (`metasystem-corpus` / [`scripts/check-metasystem.mjs`](../scripts/check-metasystem.mjs)):** запускается на `push` в `main`, по недельному расписанию (понедельник 04:00 UTC) и вручную через `workflow_dispatch`.
   - Делает `--depth 1` клон `ostis-ai/ostis-metasystem` и `ostis-ai/ims.ostis.kb`, уважая `repo.path`, вложенные `.path` и `!`-исключения.
   - Прогоняет `readScs -> writeScs -> readScs` и `readGwf -> writeScs -> readScs` по всему корпусу и компилирует экспортированные `.scs` батчами по 150 файлов в `sc-builder`.
   - Если внутри батча есть ошибка, скрипт автоматически изолирует проблемный файл поштучно и перепроверяет _исходный_ upstream-файл в `sc-builder`, чтобы отделить дефекты самого upstream (явно документируемые в [`standards/metasystem-known-issues.json`](../standards/metasystem-known-issues.json)) от регрессий OSTIS Studio.

### 7.3. Как безболезненно мигрировать на `sc-machine 0.11` (или проверить `0.10.5`)

Благодаря единому lock-файлу и `SC_MACHINE_IMAGE` миграция не требует поиска захардкоженных версий по проекту:

```bash
# 1. Пробный прогон против нового образа без изменения lock-файла:
SC_MACHINE_IMAGE=ostis/sc-machine:0.10.5 npm run check:upstream

# 2. Обновление scs.g4 и синхронизация lock + docker-compose:
npm run sync:upstream -- --ref 0.11.0 --image 0.11.0

# 3. Проверка локальных и корпусных гейтов (включая сверку ScType с ts-sc-client):
npm run check:quiet && npm run check:upstream
```

Если в `0.11` изменятся коннекторы в `scs.g4` или биты `ScType` в новой версии `ts-sc-client`, контрактные тесты (`tests/scs.grammar-sync.test.ts`, `tests/core.scType.test.ts` и `sync-upstream.mjs`) мгновенно укажут точную дельту для обновления `connectorTable.ts` и `scTypeConstants.ts`.
