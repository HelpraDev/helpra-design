import { localized } from "../localizedCopy.js";
import type { CSSProperties } from "react";
import type { ScreenConstantEntry } from "./screenConstants.js";
import type { SystemToken } from "./systemBrowser.types.js";
import { resolveTokenValue } from "./systemTokens.js";
import { systemValueStyle } from "./systemValueStyle.js";

type Theme = "light" | "dark";
type Tokens = ReadonlyMap<string, SystemToken>;

export function screenConstantSurfaces(tokens: Tokens): Record<Theme, CSSProperties> {
  function color(name: string, theme: Theme) {
    const token = tokens.get(name) ?? tokens.get(`color.${name}`);
    return systemValueStyle("color", resolveTokenValue(token?.value, theme, tokens));
  }
  return {
    light: { backgroundColor: color("bg", "light"), color: color("ink", "light") },
    dark: { backgroundColor: color("bg", "dark"), color: color("ink", "dark") },
  };
}

const typographyStyle: Readonly<Record<string, keyof CSSProperties>> = {
  font: "font",
  "font-family": "fontFamily",
  "font-size": "fontSize",
  "font-style": "fontStyle",
  "font-weight": "fontWeight",
  "line-height": "lineHeight",
  "letter-spacing": "letterSpacing",
  "word-spacing": "wordSpacing",
};

function sampleShape(category: ScreenConstantEntry["category"], property: string, value: string) {
  switch (category) {
    case "color":
      return <span className="constant-swatch" style={{ backgroundColor: value }} />;
    case "shadow":
      return property === "text-shadow"
        ? <span className="constant-type" style={{ textShadow: value }}>{localized("Аа")}</span>
        : <span className="constant-tile" style={{ boxShadow: value }} />;
    case "radius":
      return <span className="constant-tile" style={{ borderRadius: value }} />;
    case "size":
      return property === "height"
        ? <span className="constant-size vertical" style={{ height: value }} />
        : <span className="constant-size" style={{ width: value }} />;
    case "spacing":
      if (property === "gap")
        return <span className="constant-gap" style={{ gap: value }}><span /><span /></span>;
      return (
        <span className="constant-spacing" style={property === "margin" ? undefined : { padding: value }}>
          <span style={property === "margin" ? { margin: value } : undefined} />
        </span>
      );
    case "type": {
      const style = typographyStyle[property];
      if (!style) return null;
      return (
        <span className="constant-type" style={{ [style]: value }}>
          {property === "line-height" ? <>{localized("Аа 123")}<br />{localized("Аа 123")}</> : localized("Аа 123")}
        </span>
      );
    }
    default:
      return null;
  }
}

export function ScreenConstantSample({ entry, value, surface, theme }: {
  entry: ScreenConstantEntry;
  value: string;
  surface: CSSProperties;
  theme: Theme;
}) {
  const { property, category } = entry;
  const supported = property && !/\bvar\s*\(|^(inherit|initial|unset|revert(?:-layer)?)$/i.test(value.trim()) &&
    systemValueStyle(property, value);
  if (!property || !supported) return <span aria-hidden="true" className="system-muted">—</span>;
  return (
    <span aria-hidden="true" className={`screen-constant-sample theme-${theme}`} style={surface}>
      {sampleShape(category, property, supported)}
    </span>
  );
}
