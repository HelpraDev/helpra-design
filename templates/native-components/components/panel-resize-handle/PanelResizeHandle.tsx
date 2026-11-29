import "../styles.css";
import type { HTMLAttributes } from "react";
import { cx } from "../class-names";
import type { PanelResizeOrientation } from "../shell-resizer";

export const panelResizeTrackSize = 1;

export interface PanelResizeHandleProps {
  readonly className?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly isResizing?: boolean | undefined;
  readonly label: string;
  readonly max: number;
  readonly min: number;
  readonly orientation: PanelResizeOrientation;
  readonly resizeProps: HTMLAttributes<HTMLDivElement>;
  readonly value: number;
}

export function PanelResizeHandle({
  className,
  disabled = false,
  isResizing = false,
  label,
  max,
  min,
  orientation,
  resizeProps,
  value
}: PanelResizeHandleProps) {
  return (
    <div
      {...resizeProps}
      aria-disabled={disabled || undefined}
      aria-hidden={disabled || undefined}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuemax={Math.round(max)}
      aria-valuemin={Math.round(min)}
      aria-valuenow={Math.round(value)}
      className={cx(
        "helpra-panel-resizer",
        `helpra-panel-resizer--${orientation}`,
        isResizing && "is-resizing",
        disabled && "is-disabled",
        className
      )}
      role="separator"
      tabIndex={disabled ? -1 : 0}
    />
  );
}
