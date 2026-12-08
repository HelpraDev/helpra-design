---
name: helpra-screen-composition
description: Собирай и правь HTML-макеты Helpra Design из публичного пула компонентов, меняй общие константы экранов и проверяй результат в редакторе и при согласованной публикации. Применяй к переносимым проектам с component-pool-v1.
---

# Сборка экранов в Helpra Design

1. Вызови `design_list_projects({})` и выбери `workingCopyId` нужного проекта. Для рабочей копии возьми `contentRevision` из `design_get_context({workingCopyId, detail:"summary"})`. Для опубликованного проекта используй `publication.contentRevision` из списка.
2. Вызови `design_get_project_brief({workingCopyId, contentRevision, view:"legacy", focus, maxSamples:1, includeTokens:false})`. Этот вид возвращает `screenComposition`. В `focus` передай название раздела, например «Главная». Сверь `project.contentRevision` с выбранной ревизией.
3. Прочитай `design_get_guide({view:"section", section:"designing-screens"})`. Используй ту же `contentRevision` в `design_query_graph`, чтении исходников и снимках. Если сохранённый снимок недоступен, следуй разделу о рабочей ревизии в гайде.

`screenComposition.mode: "component-pool-v1"` означает, что проект поддерживает рецепты (`design.manifest.json`, `extensions.componentScreens: 1`). Пользуйся `publicComponents`, `publicPoolPath`, `constantsPath` и `example` из brief, если они есть. Для `legacy` используй процедуру исходников из `helpra-design`. Если редактор или подключение работает только на чтение либо API не поддерживает операцию, выполни запись в авторизованной локальной копии через совместимый редактор.

До первого сохранения проверь, запускает ли оно автоотправку. Правила доставки приведены в третьем сценарии.

## 1. Собрать или поправить экран

Найди публичный компонент и порядок его слотов в `screenComposition.publicComponents` из брифа. Возьми соседний экран как образец оболочки. Сохрани уместные навигацию, границы колонок, прокрутку и состояние панелей. Если замечание пришло с одного макета, проверь тот же элемент в других состояниях и темах в пределах запроса.

Для рабочего раздела используй пример с `helpra.workspace-screen` из брифа. В нём две области. Слева находятся знак Helpra, выбор пространства, вкладки разделов и профиль. Справа — рабочая поверхность с шапкой и содержимым. Для другого раздела обнови активный пункт, заголовок, действия и содержимое. Проверь, что при сворачивании навигации правая область занимает свободную ширину, а при раскрытии возвращается к исходной границе. Для писем, маркетинговых страниц и отдельных диалогов выбирай компоненты по их образцам.

Через MCP прочитай рецепт существующего экрана по точному пути `X.screen.json` (`X` — путь HTML). У образцов путь указан в `sampleScreens[].compositionPath`. Читай рецепт и файлы пула через `design_get_context({workingCopyId, contentRevision, detail:"files", read:"chunk", paths:[path]})` без селектора макета. В рецепте каждый узел содержит `use` и `slots`. Слот — массив вложенных узлов или экранированного текста по типу слота. Пустой слот — `[]`. В новый макет добавляй публичные ID, для существующего допустимы его собственные архивные ID. Меняй рецепт, а HTML сохраняй через операцию сборки композиции.

Агент получает готовое дерево рабочего экрана в `screenComposition.example.value.composition`, когда `screenComposition.example.value.name` равно `Рабочий экран Helpra`. Слоты `helpra.workspace-area` идут в порядке «иконка», «название», «действия», «содержимое». Для нового раздела возьми дерево целиком, замени вложенные блоки и отправь его одной операцией. Ниже создаётся исходный вариант с «Главной».

```js
const preset = brief.screenComposition.example
const composition = structuredClone(preset.value.composition)
await design_mutate_topology({
  workingCopyId,
  operationId,
  expectedRevision: brief.project.contentRevision,
  kind: "create",
  entity: "artboard",
  parentId: pageId,
  value: { name: "Главная", composition },
})
```

Для правки отправь `kind:"compose"`, `entity:"artboard"`, `id:artboardId` и `value:{composition}` без `parentId`. Используй новый `operationId` для каждой новой правки. При конфликте перечитай ревизию и рецепт, затем заново примени свою правку к актуальному составу. Операция сохраняет рецепт и собранный HTML вместе.

## 2. Изменить общую константу или компонент

1. Вызови `design_get_project_brief` с `view: "legacy"`, `workingCopyId` и текущей `contentRevision`. Возьми путь из `screenComposition.constantsPath`, обычно `components/screen-constants.json`. Для компонентов используй `screenComposition.publicPoolPath`. При отсутствии этих полей сначала уточни формат проекта по брифу.
2. В подтверждённой локальной рабочей копии найди потребителей по рецептам, определениям компонентов и шаблонам `*.css.tokens.json`. Для общей светлой тени проверь запись `shadow.lift.light` и ссылки `[[hd-token:shadow.lift.light]]`. Измени авторский JSON в нужной теме. Сохраняй ID используемых компонентов, количество и порядок их слотов. Для одного экрана меняй его композицию по шагу 1.
3. Укажи в `PROJECT_DIR` путь к рабочей копии, где лежит `design.manifest.json`. Вызови сборку из npm. Она обновит HTML из рецептов и CSS из токенных шаблонов. `--check` сверит сгенерированные файлы с авторскими источниками. Для удалённого проекта выполни сборку в авторизованной локальной копии. Если применяешь подготовленную правку через `design_apply_changes`, передай авторские и сгенерированные файлы в одном запросе с `changeScope: { kind: "project" }`, `expectedRevision` и `expectedHash` каждого файла.

```sh
npx -y @helpra/design build-screens "$PROJECT_DIR"
npx -y @helpra/design build-screens "$PROJECT_DIR" --check
```

4. Получи новую `contentRevision` через `design_get_context` с `detail: "summary"`. Вызови `design_validate({workingCopyId, contentRevision})` через MCP или запиши те же поля в `validate.json` для CLI.

```sh
npx -y @helpra/design call design_validate --input validate.json
```

## 3. Проверить предпросмотр и доставку

1. Открой сохранённый макет в предпросмотре рабочего проекта. Через MCP используй `design_render` и `design_screenshot_artboard` с `workingCopyId`, `artboardId` и новой `contentRevision`. Сравни с образцом при тех же размерах окна и теме. Проверь затронутые состояния. Для общей тени или компонента открой реальные экраны-потребители в светлой и тёмной темах. Проверь взаимодействия в живом предпросмотре, если правка их затрагивает.
2. Сверь репозиторий и ветку по настройкам рабочего проекта и действующему процессу публикации. Уточни, какие исходники и сборка попадут в Git. Если сохранение в этой рабочей копии уже запускает автоотправку, используй её только при разрешении на отправку этой правки в этот репозиторий и ветку. Для локальной проверки без такого разрешения выбери рабочую копию без автоотправки.
3. При разрешённой доставке проверь фактический SHA в GitLab и изменённые файлы в целевом каталоге. Если предусмотрена активация опубликованной версии, сверь `publication.source.gitCommit` и `contentRevision` в удалённом `design_list_projects`, затем открой затронутый макет. Для разрешённого вызова `design_publish_changes` используй отдельное подключение издателя и процедуру из `design_get_guide({view:"section", section:"mcp-workflow"})`. Передай ревизию макета, результат визуальной проверки и подтверждённый статус GitLab и активации.
