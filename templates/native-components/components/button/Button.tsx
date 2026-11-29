import "../styles.css";
import type { ButtonHTMLAttributes } from "react";
import { cx } from "../class-names";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "add";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly size?: ButtonSize;
  readonly variant?: ButtonVariant;
}

export function Button({ className, size = "md", type = "button", variant = "primary", ...props }: ButtonProps) {
  return <button className={cx("helpra-button", `helpra-button--${variant}`, `helpra-button--${size}`, className)} type={type} {...props} />;
}
