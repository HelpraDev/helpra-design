import { HelpraLogoMark } from "@helpra/ui";

export function Brand({
  compact = false,
  variant = "default",
}: {
  compact?: boolean;
  variant?: "default" | "home";
}) {
  if (variant === "home") {
    return (
      <div className="home-brand helpra-logo">
        <HelpraLogoMark className="home-brand-mark" />
        <span>Helpra Design</span>
      </div>
    );
  }
  return (
    <div className="wordmark helpra-logo">
      <HelpraLogoMark className="brand-mark" />
      {!compact && (
        <>
          <span>Helpra</span>
          <strong>Design</strong>
        </>
      )}
    </div>
  );
}
