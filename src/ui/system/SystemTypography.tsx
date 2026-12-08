import { Details } from "@helpra/ui/primitives";
import { localized } from "../localizedCopy.js";
import type { CSSProperties } from "react";
import type {
  SystemBrowserSource,
  SystemTokenGroup,
} from "./systemBrowser.types.js";
import { record, text } from "./systemTokens.js";
import { systemValueStyle } from "./systemValueStyle.js";
import { useSystemVisibility } from "./useSystemVisibility.js";
import { useSystemFonts } from "./useSystemFonts.js";
import { SystemValue } from "./SystemValue.js";

function fontFamily(
  value: unknown,
  loaded: ReadonlyMap<string, string>,
): string | undefined {
  return text(value)
    ?.split(",")
    .map(
      (family) =>
        loaded.get(family.trim().replace(/^["']|["']$/g, "")) ?? family,
    )
    .join(",");
}

export function SystemTypography({
  group,
  source,
  query,
  onCopy,
}: {
  group: SystemTokenGroup;
  source: SystemBrowserSource;
  query: string;
  onCopy: (value: string) => void;
}) {
  const visibility = useSystemVisibility();
  const fonts = useSystemFonts(source, group.data, visibility.visible);
  const data = record(group.data);
  const families = record(data.families);
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const matchesGroup = `${group.key} ${group.label}`
    .toLowerCase()
    .includes(query);
  return (
    <div ref={visibility.ref} className="system-typography">
      {Object.keys(families).length > 0 && (
        <div className="system-font-families">
          {Object.entries(families).map(([name, family]) => (
            <div key={name}>
              <strong>{name}</strong>
              <SystemValue
                value={family}
                label={localized("Семейство %1", name)}
                onCopy={onCopy}
              />
            </div>
          ))}
        </div>
      )}
      {fonts.errors.length > 0 && (
        <p className="system-inline-error">
          {localized("Шрифт из источника не загружен:") + " "}{fonts.errors.join(" ")}
        </p>
      )}
      {groups.map((entry: unknown, index) => {
        const collection = record(entry);
        const styles = Array.isArray(collection.styles)
          ? collection.styles
          : [];
        const visible = styles.filter(
          (item: unknown) =>
            !query ||
            matchesGroup ||
            JSON.stringify(item).toLowerCase().includes(query) ||
            text(collection.name)?.toLowerCase().includes(query),
        );
        if (!visible.length) return null;
        return (
          <div
            className="system-type-group"
            key={text(collection.name) ?? index}
          >
            <h3>{text(collection.name) ?? text(collection.family)}</h3>
            <ul className="system-type-styles">
              {visible.map((item: unknown, styleIndex) => {
                const style = record(item);
                const name = text(style.name) ?? `${styleIndex + 1}`;
                const applied: CSSProperties = {
                  fontFamily: fontFamily(
                    families[
                      text(style.family) ?? text(collection.family) ?? ""
                    ],
                    fonts.families,
                  ),
                  fontSize: systemValueStyle("font-size", style.fontSize),
                  fontWeight: systemValueStyle("font-weight", style.fontWeight),
                  lineHeight: systemValueStyle("line-height", style.lineHeight),
                  letterSpacing: systemValueStyle(
                    "letter-spacing",
                    style.letterSpacing,
                  ),
                };
                return (
                  <li key={name}>
                    <div>
                      <code>{name}</code>
                      {text(style.usage) && (
                        <Details className="system-token-usage" summary={localized("Применение")}>
                          <p>{text(style.usage)}</p>
                        </Details>
                      )}
                    </div>
                    <div className="system-type-example">
                      <p style={applied}>{text(style.sample) ?? name}</p>
                      <dl>
                        {Object.entries(style)
                          .filter(
                            ([key]) =>
                              !["name", "sample", "usage"].includes(key),
                          )
                          .map(([key, value]) => (
                            <div key={key}>
                              <dt>{key}</dt>
                              <dd>
                                <SystemValue
                                  value={value}
                                  label={`${name}.${key}`}
                                  onCopy={onCopy}
                                />
                              </dd>
                            </div>
                          ))}
                      </dl>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
