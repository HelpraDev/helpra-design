import { Input } from "@helpra/ui/primitives";
import { useState } from "react";
import type { AppearancePatch } from "./artboardPropertyEdits.js";
import type { Artboard } from "../contracts/project.js";
import { CustomSelect } from "./CustomSelect.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

type BackgroundSource = "theme" | "token" | "solid";

const BG_TOKENS = [
  { value: "--window", label: "--window" },
  { value: "--bg", label: "--bg" },
  { value: "--panel", label: "--panel" },
  { value: "--card-bg", label: "--card-bg" },
] as const;

function deriveBackgroundSource(board: Artboard): BackgroundSource {
  if (!board.background || board.background.kind === "theme_default") return "theme";
  return board.background.kind === "token" ? "token" : "solid";
}

function defaultSolidColor(board: Artboard): string {
  if (board.background?.kind === "solid") return board.background.color;
  return board.theme === "light" ? "#edeae5" : "#2a2a2a";
}

export function ArtboardBackgroundField({
  artboard,
  disabled,
  onCommit,
}: {
  artboard: Artboard;
  disabled: boolean;
  onCommit: (patch: AppearancePatch) => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [colorDraft, setColorDraft] = useState<string>();
  const bgSource = deriveBackgroundSource(artboard);
  const bgToken = artboard.background?.kind === "token" ? artboard.background.token : "--window";
  const bgColor = defaultSolidColor(artboard);

  return (
    <section className="minimal-prop-section">
      <div className="minimal-prop-label">{t("backgroundLabel")}</div>
      <CustomSelect
        className="compact inspector-select"
        aria-label={t("backgroundSourceLabel")}
        value={bgSource}
        disabled={disabled}
        onChange={(next) => {
          if (next === "theme") {
            onCommit({ background: { kind: "theme_default" } });
          } else if (next === "token") {
            onCommit({ background: { kind: "token", token: bgToken } });
          } else {
            onCommit({ background: { kind: "solid", color: bgColor } });
          }
        }}
        options={[
          { value: "token", label: t("backgroundSourceToken") },
          { value: "theme", label: t("backgroundSourceTheme") },
          { value: "solid", label: t("backgroundSourceCustom") },
        ]}
      />
      {bgSource === "token" && (
        <CustomSelect
          className="compact inspector-select"
          aria-label={t("token")}
          value={bgToken}
          disabled={disabled}
          onChange={(token) => onCommit({ background: { kind: "token", token } })}
          options={BG_TOKENS}
        />
      )}
      {bgSource === "theme" && (
        <CustomSelect
          className="compact inspector-select"
          aria-label={t("theme")}
          value={artboard.theme}
          disabled={disabled}
          onChange={(nextTheme) => {
            onCommit({
              theme: nextTheme === "light" ? "light" : "dark",
              background: { kind: "theme_default" },
            });
          }}
          options={[
            { value: "dark", label: `${t("graphiteTheme")} · --window` },
            { value: "light", label: `${t("lightThemeShort")} · --window` },
          ]}
        />
      )}
      {bgSource === "solid" && (
        <div className="inspector-color-pair">
          <input
            type="color"
            className="inspector-color-swatch"
            aria-label={t("dsPickColorLabel")}
            disabled={disabled}
            value={/^#[0-9a-f]{6}$/i.test(bgColor) ? bgColor : "#2a2a2a"}
            onChange={(event) => {
              const next = event.target.value;
              onCommit({ background: { kind: "solid", color: next } });
            }}
          />
          <Input containerClassName="design-inline-field"
            type="text"
            className="inspector-input mono"
            aria-label="HEX"
            disabled={disabled}
            value={colorDraft ?? bgColor}
            onChange={(event) => setColorDraft(event.target.value)}
            onBlur={() => {
              setColorDraft(undefined);
              if (colorDraft && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(colorDraft))
                onCommit({ background: { kind: "solid", color: colorDraft } });
            }}
          />
        </div>
      )}
    </section>
  );
}
