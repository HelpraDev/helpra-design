import type { ArtboardApprovalStatus } from "../../contracts/artboard-approval.js";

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
}: {
  status: ArtboardApprovalStatus | null;
  size?: number;
  className?: string;
}) {
  return (
    <span
      className={`approval-glyph ${status ? `approval-glyph--${status}` : ""} ${className}`.trim()}
      aria-hidden="true"
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 16 16" width={size} height={size} fill="none">
        <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.5" strokeOpacity={status ? ringOpacity[status] : 0.4} />
        {(status === "pending_approval" || status === "needs_rework") && (
          <circle cx="8" cy="8" r="2.6" fill="currentColor" />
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
