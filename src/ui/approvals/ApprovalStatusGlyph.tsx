import type { ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";
import { workflowColorStyle } from "../workflow/workflowPresentation.js";

const ringOpacity: Record<ArtboardApprovalStatus, number> = {
  pending_approval: 0.45,
  in_progress: 0.3,
  needs_rework: 0.42,
  approved: 0.55,
};

export function ApprovalStatusGlyph({
  status,
  size = 15,
  className = "",
  color,
}: {
  status: ArtboardApprovalStatus | null;
  size?: number | string;
  className?: string;
  color?: string;
}) {
  const svgSize = typeof size === "number" ? size : "100%";
  return (
    <span
      className={`approval-glyph ${status ? `approval-glyph--${status}` : ""} ${className}`.trim()}
      aria-hidden="true"
      style={{ width: size, height: size, ...(color && {
        ...workflowColorStyle(color), color: "color-mix(in srgb, var(--workflow-color) 52%, var(--ink))", flexShrink: 0,
      }) }}
    >
      <svg viewBox="0 0 16 16" width={svgSize} height={svgSize} fill="none">
        <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.5" strokeOpacity={status ? ringOpacity[status] : 0.4} />
        {(status === "pending_approval" || status === "needs_rework" && !color) && (
          <circle cx="8" cy="8" r="2.6" fill="currentColor" />
        )}
        {status === "needs_rework" && color && (
          <path d="m7 5-2.2 2.1L7 9.3M5 7.2h4.1a1.9 1.9 0 1 1 0 3.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        )}
        {status === "in_progress" && (
          <path d="M3.47 3.47A6.4 6.4 0 0 1 12.53 3.47" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        )}
        {status === "approved" && (
          <path d="M5.25 8.1 7.15 10l3.6-4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
        )}
      </svg>
    </span>
  );
}
