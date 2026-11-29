import "../styles.css";
import { CornerDownLeft } from "lucide-react";
import { cx } from "../class-names";

export interface StepIndicatorProps {
  current: number;
  total: number;
  label?: string | false;
  className?: string;
}

export function StepIndicator({ current, total, label, className }: StepIndicatorProps) {
  const count = Math.min(5, Math.max(1, Math.trunc(total)));
  const selected = Math.min(count, Math.max(1, Math.trunc(current)));
  return (
    <span className={cx("helpra-steps", className)}>
      <span aria-hidden="true" className="helpra-steps__dots">
        {Array.from({ length: count }, (_, i) =>
          <i key={i} className={cx(i + 1 < selected && "is-done", i + 1 === selected && "is-on")} />)}
      </span>
      <span className={label === false ? "helpra-visually-hidden" : "helpra-steps__label"}>
        {typeof label === "string" ? label : `Шаг ${selected} из ${count}`}
      </span>
    </span>
  );
}

export function EnterHint({ className }: { className?: string }) {
  return <span className={cx("helpra-enter-hint", className)} aria-hidden="true"><CornerDownLeft size={14} /></span>;
}
