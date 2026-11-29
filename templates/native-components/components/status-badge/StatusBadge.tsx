import "../styles.css";
import { Badge } from "../badge/Badge";
import type { BadgeProps, BadgeTone } from "../badge/Badge";
import { cx } from "../class-names";

export type StatusTone = Exclude<BadgeTone, "accent">;

export interface StatusBadgeProps extends Omit<BadgeProps, "tone"> {
  readonly tone?: StatusTone;
}

export function StatusBadge({ children, className, tone = "neutral", ...props }: StatusBadgeProps) {
  return (
    <Badge className={cx("helpra-status", className)} tone={tone} {...props}>
      {children}
    </Badge>
  );
}
