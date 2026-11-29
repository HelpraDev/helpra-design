import { localized } from "../localizedCopy.js";
import { useMemo, useState } from "react";
import { Button } from "../primitives.js";
import { CustomSelect } from "../CustomSelect.js";
import type {
  SystemBrowserSource,
  SystemComponent,
} from "./systemBrowser.types.js";
import { systemComponents } from "./systemCatalog.js";
import { SystemPreviewFrame } from "./SystemPreviewFrame.js";

export function SystemComponents({
  source,
  query,
  onFile,
}: {
  source: SystemBrowserSource;
  query: string;
  onFile: (path: string) => void;
}) {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const groups = useMemo(() => {
    const result = new Map<string, SystemComponent[]>();
    for (const component of systemComponents(source.catalog)) {
      if (
        query &&
        !localized("компоненты %1 %2 %3", component.name, component.group, component.summary ?? "")
          .toLowerCase()
          .includes(query)
      )
        continue;
      const items = result.get(component.group) ?? [];
      items.push(component);
      result.set(component.group, items);
    }
    return [...result];
  }, [source, query]);
  return (
    <>
      <div className="system-component-toolbar">
        <p className="system-muted">
          {localized("Сохранённые примеры компонентов в выбранной теме.")}</p>
        <label>
          <span className="system-visually-hidden">
            {localized("Тема превью компонентов")}</span>
          <CustomSelect
            value={theme}
            aria-label={localized("Тема превью компонентов")}
            className="compact"
            onChange={(value) => setTheme(value === "dark" ? "dark" : "light")}
            options={[
              { value: "light", label: localized("Светлая тема") },
              { value: "dark", label: localized("Тёмная тема") },
            ]}
          />
        </label>
      </div>
      {groups.map(([name, components]) => (
        <div className="system-component-group" key={name}>
          <h3>{name}</h3>
          <ul>
            {components.map((component) => (
              <li key={component.preview?.id ?? component.name}>
                <header>
                  <div>
                    <h4>{component.name}</h4>
                    {component.summary && <p>{component.summary}</p>}
                  </div>
                  {component.readme && (
                    <Button
                      variant="ghost"
                      icon="file"
                      onClick={() => onFile(component.readme ?? "")}
                    >
                      {localized("Документация")}</Button>
                  )}
                </header>
                {component.preview ? (
                  <SystemPreviewFrame
                    source={source}
                    preview={component.preview}
                    theme={theme}
                  />
                ) : (
                  <p className="system-muted">{localized("Превью не сохранено в пакете.")}</p>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}
