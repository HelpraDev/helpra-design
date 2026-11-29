import { localized } from "../localizedCopy.js";
import type { CSSProperties } from "react";
import type { SystemToken, SystemTokenGroup } from "./systemBrowser.types.js";
import { resolveTokenValue, themedValue } from "./systemTokens.js";
import { systemValueStyle } from "./systemValueStyle.js";
import { SystemValue } from "./SystemValue.js";

function TokenSample({
  group,
  value,
  theme,
  tokens,
}: {
  group: string;
  value: unknown;
  theme: "light" | "dark";
  tokens: ReadonlyMap<string, SystemToken>;
}) {
  const style: CSSProperties = {};
  if (group === "color")
    style.backgroundColor = systemValueStyle("color", value);
  else if (group === "spacing") style.width = systemValueStyle("width", value);
  else if (group === "radius")
    style.borderRadius = systemValueStyle("border-radius", value);
  else if (group === "shadow") {
    style.backgroundColor = systemValueStyle(
      "color",
      resolveTokenValue(tokens.get("bg")?.value, theme, tokens),
    );
  } else if (group === "fontSize")
    style.fontSize = systemValueStyle("font-size", value);
  else if (group === "fontWeight")
    style.fontWeight = systemValueStyle("font-weight", value);
  else if (group === "lineHeight")
    style.lineHeight = systemValueStyle("line-height", value);
  else if (group === "transition")
    style.transition = systemValueStyle(
      "transition",
      `transform ${String(value)}`,
    );
  else return null;
  if (!Object.values(style).some((item) => item !== undefined)) return null;
  return (
    <span
      aria-hidden="true"
      className={`system-token-sample sample-${group} theme-${theme}`}
      style={style}
    >
      {group === "shadow" ? (
        <span
          style={{
            boxShadow: systemValueStyle("box-shadow", value),
            backgroundColor: systemValueStyle(
              "color",
              resolveTokenValue(tokens.get("panel")?.value, theme, tokens),
            ),
          }}
        />
      ) : ["fontSize", "fontWeight"].includes(group) ? (
        localized("Аа")
      ) : group === "lineHeight" ? (
        localized("Строка\nСтрока")
      ) : (
        ""
      )}
    </span>
  );
}

export function SystemTokenSection({
  group,
  tokens,
  query,
  onCopy,
}: {
  group: SystemTokenGroup;
  tokens: ReadonlyMap<string, SystemToken>;
  query: string;
  onCopy: (value: string) => void;
}) {
  const matchesGroup = `${group.label} ${group.key}`
    .toLowerCase()
    .includes(query);
  const visible = group.tokens.filter(
    (token) =>
      !query ||
      matchesGroup ||
      `${token.name} ${token.usage ?? ""} ${JSON.stringify(token.value)}`
        .toLowerCase()
        .includes(query),
  );
  const themed = visible.some(
    (token) =>
      themedValue(token.value, "light") !== token.value ||
      themedValue(token.value, "dark") !== token.value,
  );
  return (
    <>
      {group.note && (
        <details className="system-source-note">
          <summary>{localized("Примечание из источника")}</summary>
          <p>{group.note}</p>
        </details>
      )}
      <div
        className="system-table-region"
        role="region"
        aria-label={localized("Значения: %1", group.label)}
        tabIndex={0}
      >
        <table
          className={`system-data-table system-token-table ${themed ? "themed" : "single-value"}`}
        >
          <caption className="system-visually-hidden">
            {group.label}: {visible.length} {localized("значений")}</caption>
          <thead>
            <tr>
              <th scope="col">{localized("Токен")}</th>
              {themed ? (
                <>
                  <th scope="col">{localized("Светлая тема")}</th>
                  <th scope="col">{localized("Тёмная тема")}</th>
                </>
              ) : (
                <th scope="col">{localized("Значение")}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {visible.map((token) => (
              <tr key={token.name}>
                <th scope="row">
                  <code>{token.name}</code>
                  {token.usage && (
                    <details className="system-token-usage">
                      <summary>{localized("Применение")}</summary>
                      <p>{token.usage}</p>
                    </details>
                  )}
                </th>
                {(themed
                  ? (["light", "dark"] as const)
                  : (["light"] as const)
                ).map((theme) => {
                  const value = themedValue(token.value, theme);
                  const resolved = resolveTokenValue(
                    token.value,
                    theme,
                    tokens,
                  );
                  return (
                    <td
                      key={theme}
                      data-label={
                        themed
                          ? theme === "light"
                            ? localized("Светлая тема")
                            : localized("Тёмная тема")
                          : localized("Значение")
                      }
                    >
                      <div className="system-token-value">
                        <TokenSample
                          group={group.key}
                          value={resolved}
                          theme={theme}
                          tokens={tokens}
                        />
                        <SystemValue
                          value={value}
                          label={`${token.name}${themed ? (theme === "light" ? localized(", светлая тема") : localized(", тёмная тема")) : ""}`}
                          onCopy={onCopy}
                        />
                      </div>
                      {resolved !== value && (
                        <small className="system-resolved-value">
                          → {String(resolved)}
                        </small>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
