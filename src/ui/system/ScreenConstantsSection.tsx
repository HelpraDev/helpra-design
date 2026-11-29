import { currentLanguage } from "../workbenchI18n.js";
import { localized } from "../localizedCopy.js";
import { useMemo, useState } from "react";
import { SCREEN_CONSTANTS_PATH } from "../../contracts/screen-constants.js";
import { Button, Notice } from "../primitives.js";
import { CustomSelect } from "../CustomSelect.js";
import { ScreenConstantSample, screenConstantSurfaces } from "./ScreenConstantSample.js";
import { SystemValue } from "./SystemValue.js";
import type { SystemToken } from "./systemBrowser.types.js";
import {
  screenConstantCategories,
  screenConstantMatches,
  screenConstantsTitle,
  type ScreenConstantEntry,
} from "./screenConstants.js";
import type { ScreenConstantsState } from "./useScreenConstants.js";
import "./screen-constants.css";

const pageSize = 30;
const buildCommand = "npm exec -- tsx scripts/build-component-screens.mts";
const syncCommand = "npm exec -- tsx scripts/share-screen-library.mts sync";
const scopes = [
  { value: "main", get label() { return localized("Основные"); } },
  { value: "archive", get label() { return localized("Архивные"); } },
  { value: "all", get label() { return localized("Все"); } },
] as const;

function downloadRegistry(source: string) {
  const href = URL.createObjectURL(new Blob([source], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = href;
  link.download = "screen-constants.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function ScreenConstantSource({ onCopy }: {
  onCopy: (value: string) => void;
}) {
  return (
    <details className="screen-constant-source">
      <summary>{localized("Как изменить константы")}</summary>
      <p>{localized("Меняйте основные значения строками CSS. Связанные варианты обновятся при пересборке. Запускайте команды из каталога Helpra Design, подставив свои пути.")}</p>
      <h3>{currentLanguage() === "ru" ? "Общая библиотека компонентов" : "Shared component library"}</h3>
      <p>{localized("Измените") + " "}<code>shared-library/{SCREEN_CONSTANTS_PATH}</code> {localized("в каталоге набора. Синхронизация обновит и пересоберёт все три проекта.")}</p>
      <SystemValue value={localized("%1 \"/путь/к/набору\" --apply", syncCommand)} label={localized("команду синхронизации")} onCopy={onCopy} />
      <h3>{localized("Отдельный переносимый проект")}</h3>
      <p>{localized("Измените") + " "}<code>{SCREEN_CONSTANTS_PATH}</code> {localized("в рабочей копии проекта и пересоберите HTML и CSS.")}</p>
      <SystemValue value={localized("%1 \"/путь/к/проекту\"", buildCommand)} label={localized("команду пересборки")} onCopy={onCopy} />
      <p>{localized("Добавьте") + " "}<code>--check</code> {localized("для проверки актуальности файлов. Затем откройте рабочую копию в редакторе.")}</p>
    </details>
  );
}

function ScreenConstantsTable({ entries, tokens, onCopy }: {
  entries: readonly ScreenConstantEntry[];
  tokens: ReadonlyMap<string, SystemToken>;
  onCopy: (value: string) => void;
}) {
  const [page, setPage] = useState(0);
  const surfaces = useMemo(() => screenConstantSurfaces(tokens), [tokens]);
  if (!entries.length) return <p role="status" className="system-muted">{localized("Подходящих констант нет.")}</p>;

  const first = page * pageSize;
  const last = Math.min(first + pageSize, entries.length);
  return (
    <>
      <div className="system-table-region" role="region" aria-label={localized("Значения констант экранов")} tabIndex={0}>
        <table className="system-data-table screen-constant-table">
          <thead>
            <tr>
              <th scope="col">{localized("Ключ")}</th>
              <th scope="col">{localized("Значение CSS")}</th>
              <th scope="col">{localized("Светлый фон")}</th>
              <th scope="col">{localized("Тёмный фон")}</th>
            </tr>
          </thead>
          <tbody>
            {entries.slice(first, last).map((entry) => {
              const { value } = entry;
              return (
                <tr key={entry.id}>
                  <th scope="row">
                    <SystemValue value={entry.id} label={localized("ключ константы")} onCopy={onCopy} />
                    <small className="system-resolved-value">{screenConstantCategories[entry.category]}</small>
                  </th>
                  <td data-label={localized("Значение CSS")}>
                    {value === null ? <span className="system-muted">{localized("Ссылка не разрешилась")}</span>
                      : <SystemValue value={value} label={entry.id} onCopy={onCopy} />}
                  </td>
                  <td data-label={localized("Светлый фон")}>
                    <ScreenConstantSample entry={entry} value={value ?? ""} theme="light" surface={surfaces.light} />
                  </td>
                  <td data-label={localized("Тёмный фон")}>
                    <ScreenConstantSample entry={entry} value={value ?? ""} theme="dark" surface={surfaces.dark} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {entries.length > pageSize && (
        <div className="screen-constant-pages">
          <Button onClick={() => setPage(page - 1)} disabled={page === 0}>{localized("Назад")}</Button>
          <span role="status">{first + 1}–{last} {localized("из") + " "}{entries.length}</span>
          <Button onClick={() => setPage(page + 1)} disabled={last === entries.length}>{localized("Далее")}</Button>
        </div>
      )}
    </>
  );
}

export function ScreenConstantsSection({ state, entries, query, tokens, onCopy, onRetry }: {
  state: ScreenConstantsState;
  entries: readonly ScreenConstantEntry[];
  query: string;
  tokens: ReadonlyMap<string, SystemToken>;
  onCopy: (value: string) => void;
  onRetry: () => void;
}) {
  const [scope, setScope] = useState<(typeof scopes)[number]["value"]>("main");
  const [category, setCategory] = useState("");
  const matches = useMemo(
    () => entries.filter((entry) => screenConstantsTitle().toLowerCase().includes(query) || screenConstantMatches(entry, query)),
    [entries, query],
  );
  if (state.status === "loading") return <p role="status">{localized("Загружаем константы…")}</p>;
  if (state.status === "error") return (
    <>
      <Notice error>{localized("Не удалось прочитать константы.") + " "}{state.message}</Notice>
      <Button onClick={onRetry}>{localized("Повторить")}</Button>
    </>
  );
  if (state.status !== "ready") return null;
  const { registry } = state;
  const options = new Set<string>(entries.map((entry) => entry.category));
  const matchingCategory = category ? matches.filter((entry) => entry.category === category) : matches;
  const visible = scope === "all" ? matchingCategory
    : matchingCategory.filter((entry) => entry.archived === (scope === "archive"));
  return (
    <>
      <p className="screen-constant-guidance system-muted">
        {localized("Для новых компонентов используйте основные константы. Архивные сохраняют оформление перенесённых экранов.")}</p>
      <div className="screen-constant-toolbar">
        <div className="screen-constant-filters">
          <div className="screen-constant-scopes" role="group" aria-label={localized("Набор констант")}>
            {scopes.map(({ value, label }) => (
              <Button key={value} variant="ghost" aria-pressed={scope === value} onClick={() => setScope(value)}>
                {label}
              </Button>
            ))}
          </div>
          <label>
            <span className="system-visually-hidden">{localized("Категория констант")}</span>
            <CustomSelect
              value={category}
              aria-label={localized("Категория констант")}
              className="compact"
              onChange={setCategory}
              options={[
                { value: "", label: localized("Все категории") },
                ...Object.entries(screenConstantCategories)
                  .filter(([key]) => options.has(key))
                  .map(([key, label]) => ({ value: key, label })),
              ]}
            />
          </label>
        </div>
        <Button icon="download" onClick={() => downloadRegistry(registry.source)}>{localized("Скачать JSON")}</Button>
      </div>
      <ScreenConstantSource onCopy={onCopy} />
      {!visible.length && matchingCategory.length > 0 && (
        <Button variant="ghost" onClick={() => setScope("all")}>{localized("Показать совпадения во всех константах")}</Button>
      )}
      <ScreenConstantsTable
        key={JSON.stringify([query, category, scope])}
        entries={visible}
        tokens={tokens}
        onCopy={onCopy}
      />
    </>
  );
}
