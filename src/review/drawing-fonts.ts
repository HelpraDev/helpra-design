export const DRAWING_CAPTURE_FONT_FAMILY = "HelpraDrawingInter";

/** Extract and embed the package font faces in an isolated capture document. */
export function embedDrawingFonts(css: string, latin: string, cyrillic: string): string {
  return (css.match(/@font-face\s*\{[^}]+\}/g) ?? []).join("\n")
    .replaceAll('font-family: "Inter"', `font-family: "${DRAWING_CAPTURE_FONT_FAMILY}"`)
    .replaceAll('font-display: swap', 'font-display: block')
    .replaceAll("./fonts/inter-latin-wght-normal.woff2", latin)
    .replaceAll("./fonts/inter-cyrillic-wght-normal.woff2", cyrillic);
}
