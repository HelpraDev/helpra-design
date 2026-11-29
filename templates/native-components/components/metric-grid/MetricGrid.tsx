import "../styles.css";
import { useId } from "react";
import type { ReactNode } from "react";

export interface MetricItem {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}

export interface MetricGridProps {
  readonly title: string;
  readonly description: string;
  readonly metrics: readonly MetricItem[];
  readonly aside?: ReactNode;
}

export function MetricGrid({ title, description, metrics, aside }: MetricGridProps) {
  const headingId = useId();
  return (
    <section className="helpra-panel" aria-labelledby={headingId}>
      <div className="helpra-section-heading">
        <div>
          <h2 id={headingId}>{title}</h2>
          <p>{description}</p>
        </div>
        {aside}
      </div>
      <div className="helpra-metric-grid">
        {metrics.map((metric) => (
          <article className="helpra-metric" key={metric.label}>
            <span>{metric.label}</span>
            <strong>{metric.value}</strong>
            <small>{metric.detail}</small>
          </article>
        ))}
      </div>
    </section>
  );
}
