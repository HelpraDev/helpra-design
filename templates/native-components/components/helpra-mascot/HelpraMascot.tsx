import "../styles.css";
import { useId } from "react";
import { cx } from "../class-names";

export interface HelpraMascotProps {
  size?: number;
  flap?: boolean;
  loading?: boolean;
  label?: string;
  className?: string;
}

export function HelpraMascot({ size = 32, flap, loading, label, className }: HelpraMascotProps) {
  const mask = useId();
  const hinge = { transformOrigin: "325.5px 350.5px" };
  return (
    <svg className={cx("helpra-mascot", flap && "helpra-mascot--flap", loading && "helpra-mascot--loading", className)}
      width={size} height={Math.round(size * 507 / 635)} viewBox="8 52 635 507" fill="currentColor"
      overflow="visible" role={label ? "img" : undefined} aria-label={label} aria-hidden={!label}>
      <defs><mask id={mask}>
        <rect width="660" height="600" fill="white" />
        <circle cx="325.5" cy="350.5" r="138.5" fill="black" />
      </mask></defs>
      <g mask={`url(#${mask})`}>
        <g className="helpra-mascot__wing" style={hinge}>
          <ellipse cx="145.3" cy="222.4" rx="171.4" ry="118.8" transform="rotate(64.2 145.3 222.4)" />
          <ellipse cx="181.2" cy="470.4" rx="95.1" ry="77.2" transform="rotate(-24.9 181.2 470.4)" />
        </g>
        <g className="helpra-mascot__wing helpra-mascot__wing--r" style={hinge}>
          <ellipse cx="505.7" cy="222.4" rx="171.4" ry="118.8" transform="rotate(-64.2 505.7 222.4)" />
          <ellipse cx="469.8" cy="470.4" rx="95.1" ry="77.2" transform="rotate(24.9 469.8 470.4)" />
        </g>
      </g>
      <circle cx="325.5" cy="350.5" r="107.5" />
      <rect className="helpra-mascot__eye" x="271.5" y="308.5" width="30" height="60" rx="15" />
      <rect className="helpra-mascot__eye" x="349.5" y="308.5" width="30" height="60" rx="15" />
    </svg>
  );
}

export function HelpraMascotAvatar({ size = 32, className, ...props }: HelpraMascotProps) {
  return <span className={cx("helpra-mascot-avatar", className)} style={{ width: size, height: size }}>
    <HelpraMascot {...props} size={Math.round(size * 0.75)} />
  </span>;
}
