import markUrl from "./assets/helpra-mark.svg?inline";

export function Brand({
  compact = false,
  variant = "default",
}: {
  compact?: boolean;
  variant?: "default" | "home";
}) {
  if (variant === "home") {
    return (
      <div className="home-brand">
        <img
          src={markUrl}
          width="32"
          height="26"
          alt=""
          aria-hidden="true"
        />
        <span>Helpra Design</span>
      </div>
    );
  }
  return (
    <div className="wordmark">
      <img
        className="brand-mark"
        src={markUrl}
        width="30"
        height="26"
        alt=""
        aria-hidden="true"
      />
      {!compact && (
        <>
          <span>Helpra</span>
          <strong>Design</strong>
        </>
      )}
    </div>
  );
}
