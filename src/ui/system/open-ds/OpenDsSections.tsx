import { Fragment } from "react";
import type { OpenDsEdit } from "./useOpenDsPersistence.js";
import { useWorkbenchLanguage, type Language } from "../../workbenchI18n.js";
import {
  COLOR_GROUPS,
  FONT_SIZE_SPECS,
  FONT_WEIGHT_SPECS,
  LINE_HEIGHT_SPECS,
  RADIUS_SPECS,
  SHADOW_SPECS,
  SPACING_SPECS,
  TRANSITION_SPECS,
  TYPOGRAPHY_SPECS,
  type OpenDsTokenState,
} from "./openDsCatalogData.js";
import { OpenDsComponentsAndAssets } from "./OpenDsComponentsShowcase.js";
import {
  ColorChipEditor,
  CopyTokenButton,
  FontFamilyField,
  MotionSamplePreview,
  NumberTokenField,
  WeightSelectField,
} from "./OpenDsTokenEditors.js";

const pick = (lang: Language, ru: string, en: string): string => (lang === "en" ? en : ru);

export function OpenDsSections({
  tokens,
  readOnly,
  onPatch,
  onCopy,
}: {
  tokens: OpenDsTokenState;
  readOnly: boolean;
  onPatch: (patch: OpenDsEdit) => void;
  onCopy: (value: string) => void;
}) {
  const { language, t } = useWorkbenchLanguage();
  const copyPrefix = t("dsCopyTokenPrefix");
  const groupedColors = tokens.themes.length > 2;
  const colorGrid = groupedColors ? "ds-grid-colors-grouped" : "ds-grid-colors";
  const themes = tokens.themes.map(({ id, name }) => ({
    id,
    label: id === "light" ? t("dsColLight")
      : id === "dark" ? t("dsColDark")
        : name ?? (id === "contrast" ? t("dsColContrast") : id),
  }));

  return (
    <>
      <section id="sec-colors" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicColors")}</h2>
        <div className="ds-groups-stack">
          {COLOR_GROUPS.map((group, index) => (
            <div key={group.en} className="ds-subgroup">
              {(!groupedColors || index > 0) && (
                <h3 className="ds-subgroup__title">{pick(language, group.ru, group.en)}</h3>
              )}
              <div className={`ds-col-head ${colorGrid}`}>
                {groupedColors ? (
                  <>
                    <span>{t("dsColPalette")}</span>
                    <span>{t("dsColTheme")}</span>
                    <span>{t("dsTopicColors")}</span>
                  </>
                ) : (
                  <>
                    <span>{t("dsColName")}</span>
                    {themes.map(({ id, label }) => <span key={id}>{label}</span>)}
                  </>
                )}
              </div>
              {group.tokens.map((tok) => {
                const palette = tokens.colors[tok.name];
                return (
                  <div key={tok.name} className={`ds-row ${colorGrid}`}>
                    <span className="ds-token-name">{tok.name}</span>
                    {themes.map(({ id, label }) => (
                      <Fragment key={id}>
                        {groupedColors && <span className="ds-color-theme">{label}</span>}
                        <ColorChipEditor
                          tokenName={tok.name}
                          theme={id}
                          themeLabel={label}
                          value={(palette && Object.hasOwn(palette, id) ? palette[id] : palette?.dark) ?? tok.dark}
                          readOnly={readOnly}
                          onPatch={onPatch}
                        />
                      </Fragment>
                    ))}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </section>

      <section id="sec-typography" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicTypography")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-type">
              <span>{t("dsColName")}</span>
              <span>{t("dsColSpecimenStack")}</span>
              <span />
            </div>
            {TYPOGRAPHY_SPECS.map((item) => (
              <div key={item.name} className="ds-row ds-grid-type">
                <span className="ds-token-name">{item.name}</span>
                <div className="ds-type-specimen">
                  <span className={`ds-type-sample ${item.sampleClass}`}>{pick(language, item.sampleRu, item.sampleEn)}</span>
                  <FontFamilyField
                    tokenName={item.name}
                    value={tokens.fontFamilies[item.name]}
                    readOnly={readOnly}
                    onCommit={(val) => onPatch({ kind: "fontFamily", name: item.name, value: val })}
                  />
                </div>
                <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
              </div>
            ))}
          </div>
        </div>
      </section>

      <section id="sec-spacing" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicSpacing")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-metric">
              <span>{t("dsColName")}</span>
              <span>{t("dsColValue")}</span>
              <span>{t("dsColScale")}</span>
              <span />
            </div>
            {SPACING_SPECS.map((item) => {
              const val = tokens.spacing[item.name] ?? item.defaultPx;
              return (
                <div key={item.name} className="ds-row ds-grid-metric">
                  <span className="ds-token-name">{item.name}</span>
                  <NumberTokenField
                    tokenName={item.name}
                    unit="px"
                    value={val}
                    min={0}
                    max={2000}
                    step="any"
                    readOnly={readOnly}
                    onCommit={(next) => onPatch({ kind: "spacing", name: item.name, value: next })}
                  />
                  <div className="ds-space-track" aria-hidden="true">
                    <span
                      className={val === 0 ? "ds-space-bar ds-space-bar--zero" : "ds-space-bar"}
                      style={{ width: `${val === 0 ? 2 : val * 2}px` }}
                    />
                  </div>
                  <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="sec-radii" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicRadii")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-metric">
              <span>{t("dsColName")}</span>
              <span>{t("dsColValue")}</span>
              <span>{t("dsColPreview")}</span>
              <span />
            </div>
            {RADIUS_SPECS.map((item) => {
              const val = tokens.radii[item.name] ?? item.defaultPx;
              return (
                <div key={item.name} className="ds-row ds-grid-metric">
                  <span className="ds-token-name">{item.name}</span>
                  <NumberTokenField
                    tokenName={item.name}
                    unit="px"
                    value={val}
                    min={0}
                    max={9999}
                    step="any"
                    readOnly={readOnly}
                    onCommit={(next) => onPatch({ kind: "radius", name: item.name, value: next })}
                  />
                  <span className={`ds-radius-demo ds-radius-demo--${item.demo}`} aria-hidden="true" />
                  <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="sec-shadows" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicShadows")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-shadow">
              <span>{t("dsColName")}</span>
              <span>{t("dsColPreview")}</span>
              <span>{t("dsColUsage")}</span>
              <span />
            </div>
            {SHADOW_SPECS.map((item) => (
              <div key={item.name} className="ds-row ds-grid-shadow">
                <span className="ds-token-name">{item.name}</span>
                <div className="ds-shadow-well" aria-hidden="true">
                  <span className={`ds-shadow-tile ds-shadow-tile--${item.demo}`} />
                </div>
                <span className="ds-meta-note">{pick(language, item.ru, item.en)}</span>
                <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
              </div>
            ))}
          </div>
        </div>
      </section>

      <section id="sec-font-size" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicFontSize")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-metric">
              <span>{t("dsColName")}</span>
              <span>{t("dsColValue")}</span>
              <span>{t("dsColSample")}</span>
              <span />
            </div>
            {FONT_SIZE_SPECS.map((item) => {
              const val = tokens.fontSizes[item.name] ?? item.defaultPx;
              return (
                <div key={item.name} className="ds-row ds-grid-metric">
                  <span className="ds-token-name">{item.name}</span>
                  <NumberTokenField
                    tokenName={item.name}
                    unit="px"
                    value={val}
                    min={1}
                    max={400}
                    step="any"
                    readOnly={readOnly}
                    onCommit={(next) => onPatch({ kind: "fontSize", name: item.name, value: next })}
                  />
                  <span className={`ds-size-sample ds-size-sample--${item.cls}`}>{pick(language, item.ru, item.en)}</span>
                  <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="sec-font-weight" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicFontWeight")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-metric">
              <span>{t("dsColName")}</span>
              <span>{t("dsColValue")}</span>
              <span>{t("dsColSample")}</span>
              <span />
            </div>
            {FONT_WEIGHT_SPECS.map((item) => {
              const val = tokens.fontWeights[item.name] ?? item.defaultWeight;
              return (
                <div key={item.name} className="ds-row ds-grid-metric">
                  <span className="ds-token-name">{item.name}</span>
                  <WeightSelectField
                    tokenName={item.name}
                    value={val}
                    readOnly={readOnly}
                    onCommit={(next) => onPatch({ kind: "fontWeight", name: item.name, value: next })}
                  />
                  <span className={`ds-weight-sample ds-weight-sample--${item.cls}`}>{pick(language, item.ru, item.en)}</span>
                  <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="sec-line-height" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicLineHeight")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-metric">
              <span>{t("dsColName")}</span>
              <span>{t("dsColValue")}</span>
              <span>{t("dsColSample")}</span>
              <span />
            </div>
            {LINE_HEIGHT_SPECS.map((item) => {
              const val = tokens.lineHeights[item.name] ?? item.defaultValue;
              return (
                <div key={item.name} className="ds-row ds-grid-metric">
                  <span className="ds-token-name">{item.name}</span>
                  <NumberTokenField
                    tokenName={item.name}
                    unit=""
                    value={val}
                    min={0.1}
                    max={10}
                    step="any"
                    readOnly={readOnly}
                    onCommit={(next) => onPatch({ kind: "lineHeight", name: item.name, value: next })}
                  />
                  <span className="ds-leading-sample" style={{ lineHeight: `var(--${item.name})` }}>
                    {t("dsLeadingSampleText")}
                  </span>
                  <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="sec-transitions" className="ds-section-card">
        <h2 className="ds-section-title">{t("dsTopicTransitions")}</h2>
        <div className="ds-groups-stack">
          <div className="ds-subgroup">
            <div className="ds-col-head ds-grid-metric">
              <span>{t("dsColName")}</span>
              <span>{t("dsColValue")}</span>
              <span>{t("dsColSample")}</span>
              <span />
            </div>
            {TRANSITION_SPECS.map((item) => {
              const entry = tokens.transitions[item.name] ?? { durationMs: item.durationMs, suffix: item.suffix };
              return (
                <div key={item.name} className="ds-row ds-grid-metric">
                  <span className="ds-token-name">{item.name}</span>
                  <NumberTokenField
                    tokenName={item.name}
                    unit="ms"
                    value={entry.durationMs}
                    min={0}
                    max={60000}
                    step="1"
                    readOnly={readOnly}
                    onCommit={(next) => onPatch({ kind: "transition", name: item.name, value: next })}
                  />
                  <MotionSamplePreview durationMs={entry.durationMs} timing={entry.suffix} label={`${t("dsColSample")} ${item.name}`} />
                  <CopyTokenButton copyValue={`var(--${item.name})`} ariaLabel={`${copyPrefix} --${item.name}`} onCopy={onCopy} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <OpenDsComponentsAndAssets themes={tokens.themes} onCopy={onCopy} />
    </>
  );
}
