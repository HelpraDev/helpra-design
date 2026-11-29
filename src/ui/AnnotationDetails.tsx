import { localized } from "./localizedCopy.js";
import type { AnnotationValue } from "../contracts/annotations.js";

export function AnnotationDetails({ value }: { value: AnnotationValue }) {
  return (
    <section className="panel-section">
      <h3>{value.kind === "note" ? localized("Заметка") : localized("Текст")}</h3>
      <p className="selected-text" style={{ whiteSpace: "pre-wrap" }}>
        {value.text}
      </p>
      <dl className="property-list">
        <dt>{localized("Положение")}</dt>
        <dd>
          {value.position.x}, {value.position.y}
        </dd>
        <dt>{localized("Ширина")}</dt>
        <dd>{value.width}</dd>
        <dt>{localized("Размер текста")}</dt>
        <dd>{value.fontSize}</dd>
      </dl>
    </section>
  );
}
