import { artboardBackgroundSchema } from "../contracts/artboard-appearance.js";
import { backgroundCss } from "../ui/artboardBackground.js";

export function previewBackground(value: string | null): string {
  const parsed = artboardBackgroundSchema.safeParse(value?.startsWith("#")
    ? { kind: "solid", color: value } : { kind: "token", token: value });
  return backgroundCss(parsed.data);
}
