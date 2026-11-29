import "../styles.css";
import type { HTMLAttributes } from "react";
import { cx } from "../class-names";

export type ProfileAvatarSize = "sm" | "md";

export interface ProfileAvatarProps {
  readonly accessibleLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly label: string;
  readonly size?: ProfileAvatarSize | undefined;
  readonly title?: string | undefined;
}

export function ProfileAvatar({
  accessibleLabel,
  className,
  label,
  size = "md",
  title
}: ProfileAvatarProps) {
  const accessibilityProps: Pick<HTMLAttributes<HTMLSpanElement>, "aria-hidden" | "aria-label" | "role"> =
    accessibleLabel
      ? { "aria-label": accessibleLabel, role: "img" }
      : { "aria-hidden": true };

  return (
    <span
      {...accessibilityProps}
      className={cx("helpra-profile-avatar", `helpra-profile-avatar--${size}`, className)}
      data-private=""
      title={title}
    >
      {label}
    </span>
  );
}
