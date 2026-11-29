import "../styles.css";
import type { ReactNode } from "react";
import { cx } from "../class-names";

export interface RowCardProps {
  title: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  current?: boolean;
  onClick?: () => void;
  as?: "div" | "article" | "li" | "button";
  className?: string;
}

export function RowCard({ title, description, leading, trailing, current, onClick, as, className }: RowCardProps) {
  const Tag = as ?? (onClick ? "button" : "div");
  return (
    <Tag className={cx("helpra-row-card", current && "is-current", className)}
      aria-current={current || undefined} type={Tag === "button" ? "button" : undefined} onClick={onClick}>
      {leading ?? <span />}
      <span className="helpra-row-card__main">
        <strong>{title}</strong>
        {description && <small>{description}</small>}
      </span>
      {trailing ?? <span />}
    </Tag>
  );
}

export function RowList({ role, children, className }: { role?: string; children?: ReactNode; className?: string }) {
  return <div className={cx("helpra-row-list", className)} role={role}>{children}</div>;
}
