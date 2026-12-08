import { LaptopMinimal, SquareTerminal } from "lucide-react";
import { iconStrokeWidth } from "../icons.js";

export function DeviceIcon({ kind }: { kind: "laptop" | "terminal" | "terminal-laptop" }) {
  const Glyph = kind === "terminal" ? SquareTerminal : LaptopMinimal;
  return <Glyph className="personal-device-icon" strokeWidth={iconStrokeWidth} aria-hidden="true">
    {kind === "terminal-laptop" && <path d="m8 8 2 2-2 2m5 0h3" />}
  </Glyph>;
}
