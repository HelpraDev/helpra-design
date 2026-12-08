import { DRAWING_TEXT_LINE_HEIGHT, type DrawingText } from "../contracts/review.js";

export const DRAWING_TEXT_FONT_FAMILY = 'Inter, "Inter Cyrillic", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export function drawingTextStyle({ position, fontSize }: Pick<DrawingText, "position" | "fontSize">) {
  return {
    position: "absolute",
    left: `${position.x}px`,
    top: `${position.y}px`,
    width: "max-content",
    fontFamily: DRAWING_TEXT_FONT_FAMILY,
    fontWeight: "600",
    fontOpticalSizing: "none",
    fontSize: `${fontSize}px`,
    lineHeight: String(DRAWING_TEXT_LINE_HEIGHT),
    whiteSpace: "pre",
    tabSize: "4",
    textShadow: "0 0 1px #fff8, 0 1px 2px #0006",
  } as const;
}

export function drawingTextContent(text: string): string {
  // Give a final empty line a line box without changing its advance or visible ink.
  return !text || text.endsWith("\n") ? text + "\u200b" : text;
}

const DRAWING_THEME_COLORS = {
  light: { copper: "#d37451", blue: "#5584c9", green: "#5f9b69", violet: "#8b66c4" },
  dark: { copper: "#e08a66", blue: "#7ba3e6", green: "#79bd85", violet: "#ad8ae0" },
} as const;

export function drawingThemeColors(theme: string) {
  return DRAWING_THEME_COLORS[theme === "light" ? "light" : "dark"];
}
