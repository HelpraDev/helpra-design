import { SlidingRail } from "./SlidingRail.js";
import { Switch, Button as UiButton } from "@helpra/ui/primitives";
import { Input, Textarea } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useState, type KeyboardEvent } from "react";
import { ARTBOARD_BORDER_RADII, DEFAULT_ARTBOARD_BORDER_RADIUS } from "../contracts/artboard-appearance.js";
import type { Artboard } from "../contracts/project.js";
import { errorMessage, type DesignClient } from "./api.js";
import type { AppearancePatch, ArtboardPropertyEdit } from "./artboardPropertyEdits.js";
import type { useProject } from "./useProject.js";
import { IconButton, Icon, Notice } from "./primitives.js";
import { ArtboardBackgroundField } from "./ArtboardBackgroundField.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

const SIZE_PRESETS = [
  { id: "desktop", label: "Desktop", width: 1440, height: 900 },
  { id: "mobile", label: "Mobile", width: 390, height: 844 },
  { id: "modal", label: "Modal", width: 640, height: 480 },
] as const;

function commitOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
  event.preventDefault();
  event.currentTarget.blur();
}

export function ArtboardPropertiesSection({ client, state, artboard, onMove }: {
  client: DesignClient;
  state: Pick<ReturnType<typeof useProject>, "editArtboardProperties">;
  artboard: Artboard;
  onMove(board: Artboard, position: Artboard["position"]): void;
}) {
  const { t } = useWorkbenchLanguage();
  const [error, setError] = useState("");
  const [nameDraft, setNameDraft] = useState<string>();
  const [widthDraft, setWidthDraft] = useState<string>();
  const [heightDraft, setHeightDraft] = useState<string>();
  const [xDraft, setXDraft] = useState<string>();
  const [yDraft, setYDraft] = useState<string>();
  const [refNoteDraft, setRefNoteDraft] = useState<string>();

  const currentRadius = artboard.borderRadius ?? DEFAULT_ARTBOARD_BORDER_RADIUS;
  const canEditAppearance = client.can("design_set_artboard_appearance");
  const canEditReference = client.can("design_set_artboard_reference");
  const isReference = Boolean(artboard.reference?.enabled);
  const referenceNote = artboard.reference?.note ?? "";

  async function commit(change: ArtboardPropertyEdit) {
    setError("");
    try {
      await state.editArtboardProperties(artboard, change);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  function commitAppearance(appearance: AppearancePatch) {
    void commit({ appearance });
  }

  function commitReference(isReference: boolean, referenceNote: string | null) {
    void commit({ reference: { isReference, referenceNote } });
  }

  function commitName() {
    setNameDraft(undefined);
    const name = nameDraft?.trim();
    if (name && name !== artboard.name) commitAppearance({ name });
  }

  function commitSize(key: "width" | "height", draft: string | undefined) {
    const value = Math.round(Number(draft));
    if (value >= 120 && value <= 8192 && value !== artboard.viewport[key])
      commitAppearance({ [key]: value });
  }

  function commitPosition(key: "x" | "y", draft: string | undefined) {
    const value = Math.round(Number(draft || NaN));
    if (Number.isFinite(value) && value !== Math.round(artboard.position[key]))
      onMove(artboard, { ...artboard.position, [key]: value });
  }

  return (
    <>
      <section className="minimal-prop-section">
        <label className="inspector-field">
          <span className="minimal-prop-label">{t("artboardNameLabel")}</span>
          <Input containerClassName="design-inline-field"
            type="text"
            className="inspector-input"
            data-testid="inspector-artboard-name"
            disabled={!canEditAppearance}
            maxLength={120}
            value={nameDraft ?? artboard.name}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={commitName}
            onKeyDown={commitOnEnter}
          />
        </label>
      </section>

      <section className="minimal-prop-section">
        <div className="minimal-prop-label">{t("sizeLabel")}</div>
        <div className="minimal-prop-grid">
          <label className="minimal-metric inspector-metric-field">
            <span>{t("widthShort")}</span>
            <Input containerClassName="design-inline-field"
              type="number"
              className="inspector-input"
              data-testid="inspector-width"
              min={120}
              max={8192}
              disabled={!canEditAppearance}
              value={widthDraft ?? String(artboard.viewport.width)}
              onChange={(event) => setWidthDraft(event.target.value)}
              onBlur={() => {
                setWidthDraft(undefined);
                commitSize("width", widthDraft);
              }}
              onKeyDown={commitOnEnter}
            />
          </label>
          <label className="minimal-metric inspector-metric-field">
            <span>{t("heightShort")}</span>
            <Input containerClassName="design-inline-field"
              type="number"
              className="inspector-input"
              data-testid="inspector-height"
              min={120}
              max={8192}
              disabled={!canEditAppearance}
              value={heightDraft ?? String(artboard.viewport.height)}
              onChange={(event) => setHeightDraft(event.target.value)}
              onBlur={() => {
                setHeightDraft(undefined);
                commitSize("height", heightDraft);
              }}
              onKeyDown={commitOnEnter}
            />
          </label>
        </div>
        <SlidingRail className="inspector-choice-row" role="group" aria-label={t("sizeLabel")}>
          {SIZE_PRESETS.map((preset) => {
            const active =
              artboard.viewport.width === preset.width &&
              artboard.viewport.height === preset.height;
            return (
              <UiButton variant="ghost" size="sm"
                key={preset.id}
                type="button"
                className={`inspector-choice-btn ${active ? "active" : ""}`}
                aria-pressed={active}
                disabled={!canEditAppearance}
                onClick={() => commitAppearance({ viewport: { width: preset.width, height: preset.height } })}
              >
                {preset.label}
              </UiButton>
            );
          })}
        </SlidingRail>
      </section>

      <ArtboardBackgroundField
        artboard={artboard}
        disabled={!canEditAppearance}
        onCommit={commitAppearance}
      />

      <section className="minimal-prop-section">
        <div className="minimal-prop-label">{t("positionLabel")}</div>
        <div className="minimal-prop-grid">
          <label className="minimal-metric inspector-metric-field">
            <span>X</span>
            <Input containerClassName="design-inline-field"
              type="number"
              className="inspector-input"
              data-testid="inspector-x"
              disabled={!canEditAppearance}
              value={xDraft ?? String(Math.round(artboard.position.x))}
              onChange={(event) => setXDraft(event.target.value)}
              onBlur={() => {
                setXDraft(undefined);
                commitPosition("x", xDraft);
              }}
              onKeyDown={commitOnEnter}
            />
          </label>
          <label className="minimal-metric inspector-metric-field">
            <span>Y</span>
            <Input containerClassName="design-inline-field"
              type="number"
              className="inspector-input"
              data-testid="inspector-y"
              disabled={!canEditAppearance}
              value={yDraft ?? String(Math.round(artboard.position.y))}
              onChange={(event) => setYDraft(event.target.value)}
              onBlur={() => {
                setYDraft(undefined);
                commitPosition("y", yDraft);
              }}
              onKeyDown={commitOnEnter}
            />
          </label>
        </div>
        <div className="inspector-align-row" role="group" aria-label={t("alignLabel")}>
          {(
            [
              ["left", "alignLeft", localized("По левому краю")],
              ["center", "alignCenterH", localized("По центру")],
              ["right", "alignRight", localized("По правому краю")],
              ["top", "alignTop", localized("По верхнему краю")],
              ["bottom", "alignBottom", localized("По нижнему краю")],
            ] as const
          ).map(([dir, iconName, label]) => (
            <IconButton size="sm"
              key={dir}
              type="button"
              className="inspector-align-btn"
              aria-label={label}
              data-tooltip={label}
              disabled={!canEditAppearance}
              onClick={() => void commit({ alignment: dir })} icon={<Icon name={iconName} size={14} />} />
          ))}
        </div>
      </section>

      <section className="minimal-prop-section" data-testid="inspector-radius-section">
        <div className="minimal-prop-label">{t("borderRadiusLabel")}</div>
        <SlidingRail className="minimal-radius-group" role="group" aria-label={t("borderRadiusLabel")}>
          {ARTBOARD_BORDER_RADII.map((radius) => (
            <UiButton variant="ghost" size="sm"
              key={radius}
              type="button"
              className={`minimal-radius-btn ${currentRadius === radius ? "active" : ""}`}
              aria-pressed={currentRadius === radius}
              data-radius={radius}
              disabled={!canEditAppearance}
              onClick={() => commitAppearance({ borderRadius: radius })}
            >
              {radius}
            </UiButton>
          ))}
        </SlidingRail>
      </section>

      <section className="minimal-prop-section" data-testid="inspector-reference-section">
        <div className="inspector-switch-row">
          <span className="minimal-prop-label">{t("referenceLabel")}</span>
          <Switch checked={isReference}
            aria-label={t("referenceLabel")}
            data-testid="inspector-reference-toggle"
            disabled={!canEditReference}
            onCheckedChange={checked => commitReference(checked, checked ? referenceNote || null : null)}
          />
        </div>
        {isReference && (
          <label className="inspector-field">
            <span className="inspector-field-sub">{t("referenceNoteLabel")}</span>
            <Textarea containerClassName="design-inline-field"
              className="inspector-textarea"
              data-testid="inspector-reference-note"
              rows={2}
              maxLength={280}
              disabled={!canEditReference}
              placeholder={t("referenceNotePlaceholder")}
              value={refNoteDraft ?? referenceNote}
              onChange={(event) => setRefNoteDraft(event.target.value)}
              onBlur={() => {
                setRefNoteDraft(undefined);
                const trimmed = refNoteDraft?.trim();
                if (trimmed !== undefined && trimmed !== referenceNote) commitReference(true, trimmed || null);
              }}
            />
          </label>
        )}
      </section>

      {error && <Notice error>{error}</Notice>}
    </>
  );
}
