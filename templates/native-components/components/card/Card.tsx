import "../styles.css";
import type { HTMLAttributes } from "react";
import { cx } from "../class-names";

export type CardElement = "article" | "div" | "section";
export type CardPadding = "sm" | "md";

export interface CardProps extends HTMLAttributes<HTMLElement> {
  readonly as?: CardElement;
  readonly padding?: CardPadding;
}

export function Card({ as: Component = "section", children, className, padding = "md", ...props }: CardProps) {
  return (
    <Component className={cx("helpra-card", `helpra-card--${padding}`, className)} {...props}>
      {children}
    </Component>
  );
}
