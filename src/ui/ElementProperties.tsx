import type { ReactNode } from "react";
import type { DomNode } from "../contracts/render.js";
import type { LiveStyles } from "./useLiveInspection.js";
import { useWorkbenchLanguage } from "./workbenchI18n.js";

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="minimal-prop-section">
      <h3 className="minimal-prop-label">{label}</h3>
      {children}
    </section>
  );
}

function Metric({ label, value, locale }: { label: string; value: number; locale: string }) {
  return (
    <div className="minimal-metric">
      <span>{label}</span>
      <strong>{value.toLocaleString(locale, { maximumFractionDigits: 2, useGrouping: false })}</strong>
    </div>
  );
}

function Color({ label, value }: { label: string; value?: string }) {
  if (!value || !CSS.supports("color", value)) return null;
  return (
    <div className="minimal-fill-row">
      <span className="minimal-fill-swatch" style={{ backgroundColor: value }} aria-hidden="true" />
      <span>{label}</span>
      <span className="minimal-fill-hex">{value}</span>
    </div>
  );
}

function hasNonzeroLength(value: string | undefined): value is string {
  return Boolean(value?.split(/[\s/]+/).some((part) => part && part !== "normal" && Number.parseFloat(part) !== 0));
}

export function ElementProperties({
  node,
  liveStyles,
  transition,
}: {
  node: DomNode;
  liveStyles: LiveStyles | null;
  transition: ReactNode;
}) {
  const { t, language } = useWorkbenchLanguage();
  const current = liveStyles?.domId === node.id ? liveStyles : null;
  const styles = current?.styles;
  const radius = styles?.borderRadius?.computedValue;
  const padding = styles?.padding?.computedValue;
  const gap = styles?.gap?.computedValue;
  const background = styles?.backgroundColor?.computedValue;
  const textColor = node.text ? styles?.color?.computedValue : undefined;
  const hasFill = background && background !== "rgba(0, 0, 0, 0)" && background !== "transparent";
  const controlText = node.tag === "button" || node.tag === "a" ? node.text : "";
  const label = node.ownText || controlText || node.nodeId;

  return (
    <div className="minimal-element-properties" data-testid="element-properties">
      <section className="minimal-prop-section minimal-element-section">
        <div className="selection-title">{node.tag}</div>
        {label && <div className="minimal-element-label truncate" data-tooltip={label}>{label}</div>}
        {transition}
      </section>
      <Section label={t("positionLabel")}>
        <div className="minimal-prop-grid">
          <Metric label="X" value={node.rect.x} locale={language} />
          <Metric label="Y" value={node.rect.y} locale={language} />
        </div>
      </Section>
      <Section label={t("sizeLabel")}>
        <div className="minimal-prop-grid">
          <Metric label={t("widthShort")} value={node.rect.width} locale={language} />
          <Metric label={t("heightShort")} value={node.rect.height} locale={language} />
        </div>
      </Section>
      {hasNonzeroLength(radius) && (
        <Section label={t("borderRadiusLabel")}>
          <div className="minimal-fill-row">{radius}</div>
        </Section>
      )}
      {(hasFill || textColor) && (
        <section className="minimal-prop-section">
          <Color label={t("backgroundLabel")} value={hasFill ? background : undefined} />
          <Color label={t("textColorLabel")} value={textColor} />
        </section>
      )}
      {node.text && styles?.fontFamily && (
        <Section label={t("typographyLabel")}>
          <dl className="property-list minimal-element-values">
            <dt>{t("fontLabel")}</dt>
            <dd className="truncate" data-tooltip={styles.fontFamily.computedValue}>{styles.fontFamily.computedValue}</dd>
            <dt>{t("fontSizeLabel")}</dt><dd>{styles.fontSize?.computedValue}</dd>
            <dt>{t("fontWeightLabel")}</dt><dd>{styles.fontWeight?.computedValue}</dd>
          </dl>
        </Section>
      )}
      {hasNonzeroLength(padding) && (
        <Section label={t("paddingLabel")}>
          <div className="minimal-fill-row">{padding}</div>
        </Section>
      )}
      {hasNonzeroLength(gap) && (
        <Section label={t("gapLabel")}>
          <div className="minimal-fill-row">{gap}</div>
        </Section>
      )}
      {!styles && (
        <p className="minimal-prop-label" role="status">
          {t(current?.status === "loading" ? "loadingElementStyles" : "elementStylesUnavailable")}
        </p>
      )}
    </div>
  );
}
