import { Skeleton } from "@helpra/ui/primitives";
import { localized } from "./localizedCopy.js";
import { useDeferredSkeleton } from "./useDeferredSkeleton.js";

export function AccountSkeleton({ rows = 2, className = "", startedAt }: { rows?: number; className?: string; startedAt?: number }) {
  const skeleton = useDeferredSkeleton<HTMLDivElement>(startedAt);
  return <div ref={skeleton} className={`account-skeleton ${className}`} data-deferred-skeleton role="status" aria-label={localized("Загрузка…")}>
    {Array.from({ length: rows }, (_, index) =>
      <div key={index} className="account-list-row account-skeleton-row" aria-hidden="true"><Skeleton shape="line" /><Skeleton shape="line" /></div>)}
  </div>;
}

export function Avatar({ name, large = false, single = large }: { name: string; large?: boolean; single?: boolean }) {
  const initials = name.trim().split(/\s+/u).slice(0, single ? 1 : 2).map(word => Array.from(word)[0] ?? "").join("");
  return <span className={`account-avatar initials-avatar${large ? " account-portrait" : ""}`} aria-hidden="true" data-private="">
    <span>{initials.toUpperCase()}</span>
  </span>;
}
