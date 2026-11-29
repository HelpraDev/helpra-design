import "../styles.css";
import { helpraMarkPath } from "../helpra-mark-path";

export interface HelpraLogoProps {
  readonly compact?: boolean;
}

export interface HelpraLogoMarkProps {
  readonly className?: string;
}

export function HelpraLogo({ compact = false }: HelpraLogoProps) {
  return (
    <span className={compact ? "helpra-logo helpra-logo--compact" : "helpra-logo"}>
      <HelpraLogoMark />
      <span className="helpra-logo__word">Helpra</span>
    </span>
  );
}

export function HelpraLogoMark({ className = "helpra-logo__mark" }: HelpraLogoMarkProps) {
  return (
    <svg aria-hidden="true" className={className} viewBox="0 0 544 430">
      <path d={helpraMarkPath} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
