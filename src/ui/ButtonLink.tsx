import type { ComponentPropsWithoutRef } from "react";
import { buttonLinkClasses, iconButtonLinkClasses } from "./buttonLinkClasses.generated.js";

type ButtonLinkProps = ComponentPropsWithoutRef<"a"> & { href: string; "data-tooltip"?: string } & (
  | { iconOnly?: false; variant?: keyof typeof buttonLinkClasses; size?: "sm" | "md" }
  | { iconOnly: true; "aria-label": string; variant?: never; size?: never }
);

export function ButtonLink({
  children, className, iconOnly, variant = "secondary", size = "md", ...props
}: ButtonLinkProps) {
  const appearance = iconOnly ? iconButtonLinkClasses.button : buttonLinkClasses[variant][size];
  return <a {...props} className={className ? `${appearance} ${className}` : appearance}>
    {iconOnly ? <span aria-hidden="true" className={iconButtonLinkClasses.icon}>{children}</span> : children}
  </a>;
}
