# Общий пул компонентов экранов

Проект с режимом `component-pool-v1` хранит константы, определения компонентов и рецепты рядом с результатами сборки. Путь к файлу констант и к публичному пулу можно получить через `design_get_project_brief` с `view: "legacy"`. Используйте `screenComposition.constantsPath` и `screenComposition.publicPoolPath`.

Пример раскладки переносимого проекта

```text
example-project/
  design.manifest.json
  components/
    screen-constants.json
    screen-pool.json
  src/
    screens/
      overview.html.screen.json
      helpra-screen-fonts.css
      overview.html
    layout.css.tokens.json
    layout.css
```

Редактируйте константы, определения компонентов, рецепты или шаблоны `*.css.tokens.json`. Компоненты и шаблоны используют ссылки вида `[[hd-token:shadow.lift.light]]`. Сохраняйте ID используемых компонентов и порядок их слотов.

Из каталога, рядом с которым лежит переносимый проект, запустите сборку и проверку.

```sh
PROJECT_DIR=./example-project
npx -y @helpra/design build-screens "$PROJECT_DIR"
npx -y @helpra/design build-screens "$PROJECT_DIR" --check
```

При использовании отдельной зарегистрированной дизайн-системы сборщик принимает `--state-dir DIR` для её реестра или `--design-system-root DIR` для проверенной локальной копии. Проверка `--check` возвращает код 1 при устаревших файлах или незавершённой транзакции. В случае прерывания повторите сборку в том же проекте, затем повторите проверку.

Для нескольких переносимых проектов обновите соответствующие авторские файлы в каждой копии и повторите сборку с её путём. Проверьте новые ревизии через `design_validate` и откройте затронутые страницы. Подробнее о сохранении, проверке и доставке изменений в [инструкции по композиции экранов](../skills/helpra-screen-composition/SKILL.md).
