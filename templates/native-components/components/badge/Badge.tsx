import "../styles.css";
import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "../class-names";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly children: ReactNode;
  readonly tone?: BadgeTone;
}

export function Badge({ children, className, tone = "neutral", ...props }: BadgeProps) {
  return (
    <span className={cx("helpra-badge", `helpra-badge--${tone}`, className)} {...props}>
      {children}
    </span>
  );
}
