<p align="center">
  <img src="assets/logo.png" alt="OSTIS Studio" width="190" />
</p>

<h1 align="center">OSTIS Studio</h1>

<p align="center">
  <a href="https://github.com/StasTisz/OSTIS-Studio/actions/workflows/ci.yml">
    <img src="https://github.com/StasTisz/OSTIS-Studio/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" />
  </a>
  <a href="https://github.com/StasTisz/OSTIS-Studio/actions/workflows/upstream-contract.yml">
    <img src="https://github.com/StasTisz/OSTIS-Studio/actions/workflows/upstream-contract.yml/badge.svg?branch=main" alt="Upstream Contract" />
  </a>
  <a href="https://github.com/StasTisz/OSTIS-Studio/actions/workflows/deploy-pages.yml">
    <img src="https://github.com/StasTisz/OSTIS-Studio/actions/workflows/deploy-pages.yml/badge.svg?branch=main" alt="Deploy to GitHub Pages" />
  </a>
  <a href="https://stastisz.github.io/OSTIS-Studio/">
    <img src="https://img.shields.io/badge/Web%20Demo-GitHub%20Pages-7c5cff" alt="Live Web Demo" />
  </a>
  <a href="https://github.com/StasTisz/OSTIS-Studio/releases/tag/v0.1.4">
    <img src="https://img.shields.io/badge/release-v0.1.4-2ea44f" alt="Release v0.1.4" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" />
  </a>
</p>

<p align="center">
  Современный редактор и будущая IDE для баз знаний <a href="https://github.com/ostis-ai"><strong>OSTIS 0.10+</strong></a> — замена устаревшим <strong>KBE</strong> и <strong>sc-web</strong> без изменения ядра <code>sc-machine</code>
</p>

<p align="center">
  <strong>Онлайн-демо (работает прямо в браузере):</strong>
  <a href="https://stastisz.github.io/OSTIS-Studio/">https://stastisz.github.io/OSTIS-Studio/</a>
</p>

---

## Содержание

- [О проекте](#о-проекте)
- [Проблематика OSTIS и мотивация разработки](#проблематика-ostis-и-мотивация-разработки)
- [Что уже работает](#что-уже-работает)
- [Дорожная карта развития](#дорожная-карта-развития)
- [Принцип совместимости с ядром OSTIS (Zero-Backend-Fork)](#принцип-совместимости-с-ядром-ostis-zero-backend-fork)
- [Быстрый старт и команды](#быстрый-старт-и-команды)
- [Структура репозитория](#структура-репозитория)

---

## О проекте

**OSTIS Studio** — кросс-платформенный редактор и будущая среда разработки (как **Protégé / VS Code**, но для баз знаний ОСТИС поколения **0.10+**).

**Разработчик:** Тищенко Станислав Андреевич, гр. 521702, 2 курс БГУИР.

**Суть проекта в трёх тезисах:**

- **Ядро `sc-machine` не переписывается и не форкается.** Само C++-ядро надёжное — перерабатывается с нуля только пользовательский интерфейс и цикл разработки поверх него.
- **Единый статус всех трёх языков SC-кода.** В теории OSTIS равноправны три представления: **SCg** (графы), **SCs** (текст) и **SCn** (структурированный гипертекст). На практике главным рабочим языком остаётся текстовый `SCs`, напоминающий ассемблер. Studio возвращает полноценную двустороннюю работу в единой среде сначала для `SCg ↔ SCs`, а затем и для `SCn`.
- **Инженерный цикл вместо ручной возни.** Цель — писать, рисовать, проверять ошибки на лету и запускать БЗ в одном окне, без постоянной борьбы со старыми обёртками и ручными перезапусками Docker.

## Проблематика OSTIS и мотивация разработки

1. **KBE устарел и несовместим с OSTIS 0.10.** Редактор фактически не развивается (ветка `master` замерла в ноябре 2018 года, `dev` — в марте 2021 года), привязан к формату `.gwf` и не поддерживает конструкции OSTIS 0.10 (`sc_link_class`, `~>`, `%>`, разделение `system_idtf` и `nrel_main_idtf`). Из-за устаревших типов и кодировки файлы `.gwf` на практике приходится проверять и переводить в современный `.scs`.
2. **`sc-web` технологически устарел как инструмент разработки.** Штатный веб-интерфейс построен на старом фронтенд-стеке (Python/Tornado + Grunt + jQuery), сложен в локальной сборке без Docker, на крупных графах строит трудночитаемую «медузу», не сохраняет ручную компоновку обратно в чистый `.scs` и на практике служит в основном просмотрщиком и стендом тестирования.
3. **Нет IDE с проверкой синтаксиса и кнопкой Run.** Разработчикам и студентам приходится писать `.scs` вслепую, запускать сборку и сервер, ловить случайную ошибку в логе, править файл и снова перезапускать среду.
4. **Для `SCn` нет интерактивного редактора в IDE.** В `sc-web` этот язык используется для просмотра, а для ввода БЗ на `SCn` приходится писать LaTeX-документы с макросами (`scn-latex-plugin`) и транслировать их внешней утилитой `tex2scs-translator` в `.scs`.

## Что уже работает

Выпущен стабильный релиз **`v0.1.4`** (**завершён Этап 1**) — автономный веб-редактор **SCg ↔ SCs** для любых платформ. Редактор **KBE** заменён полностью и с запасом. Подробный разбор внутреннего устройства, алгоритмов автоукладки и компилятора SCs вынесен в учебный гайд [`docs/architecture.md`](docs/architecture.md).

### Визуальное сравнение на одной схеме («КР МОИС · Вариант 100»)

**Было — KBE** _(legacy `.gwf`, без тем, кастомизации и SCs)_:

![KBE legacy editor UI](assets/screenshots/kbe-ui.png)

**Стало — OSTIS Studio `v0.1.4`** _(быстрое редактирование на холсте, раздельные `system_idtf` и `lang_en`, светлая/тёмная темы)_:

![OSTIS Studio UI with inline idtf and inspector](assets/screenshots/ostis-studio-ui.png)

<details>
<summary>Ещё примеры: живой SCs 0.10, 1:1 экспорт в тёмной/светлой темах и автоукладка неразмеченного SCs</summary>

1. **Эталонная раскладка поверх чистого SCs (`kr_variant_100_en.scs`):** файл открывается с точной композицией как в `.gwf`, при этом в правой панели остаётся чистый изоморфный **SCs 0.10** (`lang_en`, `nrel_flight`, `{ ... }`):

![OSTIS Studio dark theme with isomorphic SCs 0.10](assets/screenshots/ostis-studio-scs-dark.png)

2. **1:1 экспорт эталонной схемы (`kr_variant_100_en.scs`) в тёмной и светлой темах** (также доступен векторный [SVG 1:1](assets/screenshots/ostis-studio-export.svg)):

![OSTIS Studio 1:1 dark theme export](assets/screenshots/ostis-studio-export-dark.png)

![OSTIS Studio 1:1 light theme export](assets/screenshots/ostis-studio-export-light.png)

3. **Импорт неразмеченного `.scs` без координат (`kr_variant_100.scs`):** чистый текстовый `.scs` (без `@ostis-studio-layout:v1`) автоматически раскладывается алгоритмом `Sugiyama + авто-шины` (доступен и [векторный SVG](assets/screenshots/ostis-studio-auto-layout.svg)):

![OSTIS Studio automatic Sugiyama and bus layout in UI](assets/screenshots/ostis-studio-auto-layout-ui.png)

![OSTIS Studio automatic Sugiyama and bus layout export in dark theme](assets/screenshots/ostis-studio-auto-layout-dark.png)

</details>

**Текущие ограничения:**

- **Пока автономный режим (без живого `sc-server`):** редактор работает с локальными `.scs` / `.gwf`; WebSocket-синхронизация с `sc-memory` поверх готового контракта `src/core/ostisBoundary.ts` запланирована на Этап 2.
- **Однодокументный режим:** многофайловые проекты (`repo.path`) и синхронный Split-View `SCs ↔ SCg` относятся к Этапу 3.
- **Сверхплотные графы (`> 200–300` узлов на одном холсте):** для очень крупных БЗ в IDE понадобятся сворачиваемые контуры и просмотр окрестностей.

## Дорожная карта развития

| Этап                                                         | Суть                                                                                                                                                                                                                  | Статус                                   |
| :----------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------- |
| **Этап 1 — Замена KBE и поддержка стандарта 0.10**           | Полноценный редактор SCg/SCs по стандарту 0.10 с автоукладкой, стилусом, сохранением раскладки в `.scs` и экспортом SVG/PNG.                                                                                          | **Завершён (`v0.1.4`)**                  |
| **Этап 2 — Замена `sc-web`, живой `sc-server`**              | Прямое подключение к живому `sc-server` (`ws://...:8090`) без старой обвязки `sc-web`: просмотр/правка `sc-memory`, поиск по шаблонам `ScTemplate`, события и запуск агентов.                                         | Следующий шаг <br/>(начало 2027 года)    |
| **Этап 3 — Веб-IDE в браузере**                              | Среда разработки для многофайловых БЗ (`repo.path`): подсветка и проверка SCs на лету, кнопка **Run** и отладчик. Делается сначала в браузере, чтобы быстро тестировать без пересборки установщиков.                  | На курсач (?)                            |
| **Этап 4 — Нативное приложение (ПК и планшет)**              | Упаковка готовой IDE в локальное приложение (как VS Code или Protégé) с прямым доступом к папкам на диске и встроенным запуском ядра без ручной возни с Docker.                                                       | На курсач (?)                            |
| **Этап 5 — Высокоуровневые интерфейсы (`v1.0`, диплом/НИР)** | Интерактивный редактор **SCn** в единой среде (писать БЗ структурированным текстом с трансляцией в `SCs`/`SCg` без ручного LaTeX), визуальные конструкторы (в духе ComfyUI) и ИИ-ассистенты с проверкой через парсер. | Исследовательский проект на долгое время |

<details>
<summary>История патчей Этапа 1 (<code>v0.1.0</code> → <code>v0.1.4</code>)</summary>

- `v0.1.0` — ядро `ScType` 0.10, все 105 коннекторов `scs.g4`, многоязычные `nrel_main_idtf`, `sc-link` / `sc_link_class`, изоляция GWF, автоукладка Sugiyama и контрактный пайплайн `sc-builder`.
- `v0.1.1` — убрано мерцание холста при перетаскивании крупных схем, дополнены русские `nrel_main_idtf` в примере КР.
- `v0.1.2` — добавлен открытый комментарий `@ostis-studio-layout:v1` внутри `.scs` для сохранения ручной раскладки и инкрементальной доукладки. Формат `.gwf` переведён в статус устаревшего legacy-импортёра.
- `v0.1.3` — 1:1 экспорт в векторный SVG и HiDPI PNG (до 4×), а также загрузка, предпросмотр изображений/аудио и скачивание бинарных файлов в `sc-link`.
- `v0.1.4` — обновление контракта до `ostis/sc-machine:0.10.2` и проверка реальных корпусов `ostis-metasystem` / `ims.ostis.kb` (`metasystem-corpus`), реестр ключевых узлов `standards/keynodes.lock.json`, исправление сворачивания `sc_node_*` внутри `(* ... *)`, глубокий рефакторинг `EditorController` и границ `core/` под Этап 2, полный TSDoc и учебный гайд [`docs/architecture.md`](docs/architecture.md).

</details>

## Принцип совместимости с ядром OSTIS (Zero-Backend-Fork)

Редактор совместим с официальным [`ostis-ai/sc-machine`](https://github.com/ostis-ai/sc-machine) (линейка `0.10.x`, актуальные патч-релизы до `0.10.5`, готов к переходу на `0.11` через `SC_MACHINE_IMAGE`) без модификации C++-бэкенда. Совместимость проверяется автоматически при каждом изменении кода в [GitHub Actions `Upstream Contract`](.github/workflows/upstream-contract.yml) через настоящий бинарный компилятор `sc-builder` из базового образа `ostis/sc-machine:0.10.2` (совпадающего с `ostis-ai/ostis-metasystem`) и тяжёлый корпусный гейт `metasystem-corpus`.

```mermaid
flowchart LR
  Up["Апстрим ostis-ai<br/>scs.g4 + keynodes.lock + ts-sc-client@0.5.0"] --> Sync["1. Проверка актуальности scs.g4<br/>по контрольной сумме SHA-256"]
  Sync --> Unit["2. Сверка типов ScType<br/>и всех 105+8 коннекторов"]
  Unit --> Export["3. Экспорт 28 схем в SCs<br/>(включая metasystem и layout:v1)"]
  Export --> Docker["4. Сборка настоящим C++ sc-builder<br/>ostis/sc-machine:0.10.2"]
  Docker --> Neg["5. 2 негативных теста + корпус<br/>ostis-metasystem / ims.ostis.kb"]
```

<details>
<summary>Подробное описание 5 шагов автоматической верификации (для преподавателей и рецензентов)</summary>

1. **Сверка грамматики и ключевых узлов с апстримом:** в [`standards/scs-grammar/scs.g4`](standards/scs-grammar/scs.g4) и [`standards/upstream.lock.json`](standards/upstream.lock.json) закреплена официальная ANTLR4-грамматика `sc-machine` и её SHA-256, а в [`standards/keynodes.lock.json`](standards/keynodes.lock.json) — реестр ключевых узлов `ostis-standard`, `sc-component-manager` и `sc-machine`. Команда `npm run sync:upstream -- --check` отслеживает расхождения с апстримом.
2. **Побитовая сверка типов и правил:** [`tests/core.scType.test.ts`](tests/core.scType.test.ts) побитово сверяет `ScType` с официальным `ts-sc-client@0.5.0`, а [`tests/scs.grammar-sync.test.ts`](tests/scs.grammar-sync.test.ts) проверяет покрытие всех **105 активных** и **8 устаревших** коннекторов `scs.g4`.
3. **Экспорт 28 контрольных схем:** [`scripts/check-upstream.mjs`](scripts/check-upstream.mjs) экспортирует в `.scs` встроенные примеры, реальные legacy `.gwf`, реальные спецификации из [`standards/metasystem-samples/`](standards/metasystem-samples/), блоки из [`docs/ostis-0.10-spec.md`](docs/ostis-0.10-spec.md), схемы с `@ostis-studio-layout:v1` и стресс-схему со всеми 105 коннекторами, URL и вложенными контурами.
4. **Компиляция в реальном C++ `sc-builder`:** официальный контейнер `ostis/sc-machine:0.10.2` собирает каждую из 28 схем в чистое хранилище `kb.bin` с проверкой отсутствия `ExceptionParseError` и подтверждением, что комментарий `@ostis-studio-layout:v1` прозрачен для компилятора.
5. **Защита от фиктивной проверки и корпусный тест:** `sc-builder` обязан отклонить 2 заведомо некорректных файла (`a -/> b;;` и [`kr_variant_100_syntax_error.scs`](src/app/samples/kr_variant_100_syntax_error.scs)). Дополнительно job `metasystem-corpus` ([`scripts/check-metasystem.mjs`](scripts/check-metasystem.mjs)) прогоняет полный round-trip и `sc-builder` по живым репозиториям `ostis-ai/ostis-metasystem` и `ostis-ai/ims.ostis.kb`.

Дополнительно [CI](.github/workflows/ci.yml) проверяет строгий TypeScript, архитектурные барьеры слоёв ESLint (`no-restricted-imports`), лимит размера каждого файла (`<= 500` строк; сейчас `112` модулей, макс. `456`), Prettier и **269** автотестов. Legacy-формат **GWF 1.6/2.0** (`windows-1251`) изолирован в `src/serialization/gwf/`.

</details>

## Быстрый старт и команды

Рекомендуется использовать полноценную онлайн-версию без установки: [stastisz.github.io/OSTIS-Studio](https://stastisz.github.io/OSTIS-Studio/). Для локального запуска требуется **Node.js >= 22.18**:

```bash
npm install
npm run dev
```

Сервер Vite запускается на порту `5173`.

| Команда                            | Назначение                                                                  |
| :--------------------------------- | :-------------------------------------------------------------------------- |
| `npm run dev`                      | Локальный dev-сервер (Vite)                                                 |
| `npm run build`                    | Проверка типов и production-сборка в `dist/`                                |
| `npm test`                         | Запуск всех 269 headless-тестов (unit и golden)                             |
| `npm run check`                    | Полная проверка: `typecheck` + `lint` + `format:check` + `npm test`         |
| `npm run check:upstream`           | Контрактная проверка 28 фикстур через реальный `sc-builder` 0.10.2 (Docker) |
| `npm run check:metasystem`         | Корпусная проверка `ostis-metasystem` / `ims.ostis.kb` через `sc-builder`   |
| `npm run sync:upstream -- --check` | Сверка SHA-256 локальной `scs.g4` с апстримом `ostis-ai/sc-machine`         |

## Структура репозитория

```text
├── assets/          # Логотипы и скриншоты сравнения KBE / OSTIS Studio
├── docker/          # Docker Compose для ostis/sc-machine:0.10.2 (SC_MACHINE_IMAGE)
├── docs/            # Архитектура (`architecture.md`), спецификация 0.10 и SVG-глифы
├── scripts/         # Контракты `check-upstream.mjs`, `check-metasystem.mjs`, `sync-upstream.mjs`
├── src/
│   ├── core/        # Headless-модель SCg, ScType 0.10, история, контракт `ostisBoundary.ts`
│   ├── serialization/
│   │   ├── scs/     # Лексер, парсер `scs.g4`, экспорт и `@ostis-studio-layout:v1`
│   │   └── gwf/     # Изолированный legacy-адаптер GWF 1.6/2.0 (+ xml/, text/)
│   ├── rendering/   # Canvas 2D + SVG рендереры, геометрия, автоукладка Sugiyama + Bus
│   ├── input/       # Модульный `EditorController`, сторы, жесты, Stage 2 delta planner
│   └── app/         # React + Vite интерфейс, `documentIoService`, медиа и справка 0.10
├── standards/       # `scs.g4`, `upstream.lock.json`, `keynodes.lock.json`, образцы GWF/metasystem
└── tests/           # 269 автотестов (41 файл) и golden-снимки
```
