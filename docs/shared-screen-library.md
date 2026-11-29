# Единый пул компонентов экранов

Запускайте CLI из `design-app` с установленными зависимостями. CLI поддерживает локальные рабочие копии и каталоги в Git.

## Локальные каталоги редактора

Создайте `../design-library` и сохраните в нём `projects.local.json`. Пути отсчитываются от `design-library`. Оба должны вести в отдельные внешние рабочие копии с разными ID проекта.

```json
{
  "Business": "../example-commerce/design",
  "Works": "../example-workspace/design"
}
```

```sh
npm exec -- tsx scripts/share-screen-library.mts init ../design-library
npm exec -- tsx scripts/share-screen-library.mts sync ../design-library --to ../design-library-preview
npm exec -- tsx scripts/share-screen-library.mts sync ../design-library --check --to ../design-library-preview
npm exec -- tsx scripts/share-screen-library.mts sync ../design-library --apply
npm exec -- tsx scripts/share-screen-library.mts sync ../design-library --check
```

## Каталоги в Git

Передайте путь к каталогу `design-catalog` внутри клона. В этом каталоге рядом лежат `business/`, `works/` и `shared-library/`. В примере клон находится в соседнем каталоге.

```sh
catalog=../example-catalog/design-catalog
npm exec -- tsx scripts/share-screen-library.mts sync "$catalog" --to ../design-catalog-preview
npm exec -- tsx scripts/share-screen-library.mts sync "$catalog" --check --to ../design-catalog-preview
npm exec -- tsx scripts/share-screen-library.mts sync "$catalog" --apply
npm exec -- tsx scripts/share-screen-library.mts sync "$catalog" --check
```

Для первого создания общей библиотеки в клоне запустите `init "$catalog"` тем же CLI. Команда требует, чтобы `shared-library/` ещё не существовал.

## Приватный набор миграции

После токенизации соберите `Business/`, `Works/` и `Workshop/` в одном каталоге. Для `../component-migration/output` команды выглядят так.

```sh
npm exec -- tsx scripts/share-screen-library.mts init ../component-migration/output
npm exec -- tsx scripts/share-screen-library.mts sync ../component-migration/output --to ../component-migration/output-preview
npm exec -- tsx scripts/share-screen-library.mts sync ../component-migration/output --check --to ../component-migration/output-preview
npm exec -- tsx scripts/share-screen-library.mts sync ../component-migration/output --apply
npm exec -- tsx scripts/share-screen-library.mts sync ../component-migration/output --check
```

## Изменение и проверка пула

`init` объединяет публичный пул и константы выбранных проектов. В рабочем наборе он берёт архивные компоненты из рецептов Business и Works. В приватном наборе миграции он сохраняет все архивные определения, в том числе пока неиспользуемые. Если у одного ID расходятся значения констант или фрагменты компонента, инициализация останавливается. `shared-library/baseline.json` хранит контрольные суммы файлов проекций выбранных проектов и обновляется после успешного применения.

Меняйте общие значения в `shared-library/components/screen-constants.json`. Например, значение `shadow.lift.light` можно задать ссылкой на существующий ID через `[[hd-token:другой-id]]`. Компоненты хранятся в `screen-pool.json` и `archive-pool-XX.json` в том же каталоге. `XX` — первые два hex-символа SHA-256 от ID. Сохраняйте ID и количество слотов у используемых компонентов. Чтобы перенести архивный компонент в публичный пул, переместите его запись под тем же ID из архивного файла в публичный.

- `--to` создаёт в новом каталоге переносимые копии исходников. Для рабочего набора он создаёт `business/` и `works/`, для набора миграции — `Business/`, `Works/` и `Workshop/`. Выберите место вне каталога набора и рабочих копий. `--check` проверяет проекции и собранный HTML/CSS в текущих копиях или в указанном кандидате. При расхождении команда возвращает код `1`.
- `--apply` сначала пересобирает весь выбранный набор во временной области, затем применяет проверенные изменения к существующим папкам под блокировками редактора. У изменённых проектов появляются неизменяемые снимки до и после применения. Существующие обсуждения и история остаются в исходных рабочих копиях.
- Каждая проекция содержит полный публичный пул и таблицу констант. При сборке архивный пул проекта получает ID из его рецептов. После удаления последнего экземпляра компонента очередное сохранение можно публиковать. Для этого установленное определение должно совпадать с общей библиотекой и с контрольной суммой проекта. Следующий `--apply` удалит его из проекции. Проверка отдельного кандидата с `--check --to` требует точного набора используемых ID. Чтобы использовать новый публичный ID в палитре, в описании для агентов и в макетах только из публичных компонентов, добавьте дескриптор в `src/contracts/screen-palette.ts` и соблюдайте правила расположения компонентов. Пока дескриптора нет, редактор отклоняет описание пула с таким ID.

При конфликте сохраните локальную правку, внесите её в `shared-library` и восстановите прежние байты локальной проекции из сохранённой версии. Если правили сгенерированный HTML или CSS, перенесите изменение в рецепт или шаблон и пересоберите проект.

Если после прерванного применения остался `shared-library/apply-journal.json`, запустите `recover` с тем же набором и теми же рабочими копиями. Например, для локального набора выполните команду ниже. При конфликте с обеими сохранёнными версиями файла команда укажет этот файл и сохранит журнал для сверки.

```sh
npm exec -- tsx scripts/share-screen-library.mts recover ../design-library
```
