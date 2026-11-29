import { useEffect, useState } from "react";
import { CustomSelect } from "../../CustomSelect.js";
import type { OpenDsEdit } from "./useOpenDsPersistence.js";
import { useWorkbenchLanguage } from "../../workbenchI18n.js";
import type { FontFamilyTokenName } from "./openDsCatalogData.js";
import { OpenDsIcon } from "./OpenDsIcons.js";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;

export function CopyTokenButton({
  copyValue,
  ariaLabel,
  onCopy,
}: {
  copyValue: string;
  ariaLabel: string;
  onCopy: (value: string) => void;
}) {
  return (
    <button
      type="button"
      className="helpra-icon-button helpra-icon-button--sm helpra-icon-button--ghost"
      aria-label={ariaLabel}
      data-tooltip={ariaLabel}
      onClick={() => onCopy(copyValue)}
    >
      <span className="helpra-icon-button__icon">
        <OpenDsIcon symbol="ds-icon-copy" size={14} className="ds-copy-icon" />
      </span>
    </button>
  );
}

export function ColorChipEditor({
  tokenName,
  theme,
  themeLabel,
  value,
  readOnly = false,
  onPatch,
}: {
  tokenName: string;
  theme: string;
  themeLabel: string;
  value: string;
  readOnly?: boolean;
  onPatch: (patch: OpenDsEdit) => void;
}) {
  const { t } = useWorkbenchLanguage();
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);

  const labelSuffix = `${tokenName} · ${themeLabel}`;
  const pickerHex = /^#[0-9a-fA-F]{6}/.test(value) ? value.slice(0, 7).toLowerCase() : `#${"0".repeat(6)}`;

  return (
    <div className="ds-color-chip">
      <span className="ds-swatch-host" data-theme={theme} data-preview-theme={theme !== "light" && theme !== "dark" ? "" : undefined}>
        <span className={`ds-swatch ds-swatch--${tokenName}`} />
        <input
          type="color"
          className="ds-editor ds-swatch-picker"
          aria-label={`${t("dsPickColorLabel")} ${labelSuffix}`}
          value={pickerHex}
          disabled={readOnly}
          onChange={(event) => {
            const next = `${event.target.value.toUpperCase()}${value.slice(7)}`;
            setDraft(next);
            onPatch({ kind: "color", name: tokenName, theme, value: next });
          }}
        />
      </span>
      <input
        type="text"
        className="ds-editor ds-hex-input"
        aria-label={`HEX ${labelSuffix}`}
        maxLength={9}
        spellCheck={false}
        readOnly={readOnly}
        value={draft}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          if (HEX_COLOR_RE.test(next)) {
            onPatch({ kind: "color", name: tokenName, theme, value: next.toUpperCase() });
          }
        }}
        onBlur={() => {
          if (!HEX_COLOR_RE.test(draft)) {
            setDraft(value);
          } else {
            setDraft(draft.toUpperCase());
          }
        }}
      />
    </div>
  );
}

export function NumberTokenField({
  tokenName,
  unit,
  value,
  min,
  max,
  step,
  readOnly = false,
  onCommit,
}: {
  tokenName: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step: string;
  readOnly?: boolean;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(() => String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const isValid = (raw: string): number | null => {
    if (raw.trim() === "") return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
    return parsed;
  };

  return (
    <label className="ds-value-field">
      <input
        type="number"
        className="ds-editor"
        aria-label={unit ? `${tokenName} (${unit})` : tokenName}
        min={min}
        max={max}
        step={step}
        readOnly={readOnly}
        value={draft}
        onChange={(event) => {
          const raw = event.target.value;
          setDraft(raw);
          const valid = isValid(raw);
          if (valid !== null) onCommit(valid);
        }}
        onBlur={() => {
          if (isValid(draft) === null) setDraft(String(value));
        }}
      />
      {unit ? <span className="ds-value-unit">{unit}</span> : null}
    </label>
  );
}

export function WeightSelectField({
  tokenName,
  value,
  readOnly = false,
  onCommit,
}: {
  tokenName: string;
  value: number;
  readOnly?: boolean;
  onCommit: (next: number) => void;
}) {
  const options = [...new Set([400, 500, 600, 650, 700, 750, 850, value])].sort((a, b) => a - b);
  return (
    <CustomSelect
      className="compact ds-weight-select"
      aria-label={tokenName}
      disabled={readOnly}
      value={String(value)}
      onChange={(nextValue) => {
        const parsed = Number(nextValue);
        if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 1000) {
          onCommit(Math.round(parsed));
        }
      }}
      options={options.map((opt) => ({ value: String(opt), label: String(opt) }))}
    />
  );
}

function supportsFontFamily(stack: string): boolean {
  const trimmed = stack.trim();
  if (!trimmed) return false;
  if (typeof CSS !== "undefined" && typeof CSS.supports === "function") {
    return CSS.supports("font-family", trimmed);
  }
  return true;
}

export function FontFamilyField({
  tokenName,
  value,
  readOnly = false,
  onCommit,
}: {
  tokenName: FontFamilyTokenName;
  value: string;
  readOnly?: boolean;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);

  return (
    <input
      type="text"
      className="ds-editor ds-family-editor"
      aria-label={tokenName}
      readOnly={readOnly}
      value={draft}
      onChange={(event) => {
        const next = event.target.value;
        setDraft(next);
        if (supportsFontFamily(next)) onCommit(next.trim());
      }}
      onBlur={() => {
        if (!supportsFontFamily(draft)) setDraft(value);
      }}
    />
  );
}

export function MotionSamplePreview({ durationMs }: { durationMs: number }) {
  const [shifted, setShifted] = useState(false);
  return (
    <span
      className="ds-motion-sample"
      onPointerEnter={() => setShifted((prev) => !prev)}
      onClick={() => setShifted((prev) => !prev)}
    >
      <span
        className={shifted ? "ds-motion-dot is-shifted" : "ds-motion-dot"}
        style={{ transitionDuration: `${durationMs}ms` }}
      />
    </span>
  );
}
