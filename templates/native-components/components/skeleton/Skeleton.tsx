import "../styles.css";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "../class-names";

export interface SkeletonProps {
  variant?: "text" | "title" | "block" | "card" | "circle";
  width?: CSSProperties["width"];
  height?: CSSProperties["height"];
  className?: string;
  style?: CSSProperties;
}

export function Skeleton({ variant = "block", width, height, className, style }: SkeletonProps) {
  return <span aria-hidden="true" className={cx("helpra-skeleton", `helpra-skeleton--${variant}`, className)} style={{ width, height, ...style }} />;
}

export function SkeletonGroup({ children, className, label = "Загрузка", gap = 8 }:
  { children?: ReactNode; className?: string; label?: string; gap?: number }) {
  return <div className={className} aria-busy="true" role="status" aria-label={label} style={{ display: "grid", gap }}>{children}</div>;
}
