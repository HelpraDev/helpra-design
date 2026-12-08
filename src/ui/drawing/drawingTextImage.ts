import latinFontUrl from "@helpra/ui/fonts/inter-latin-wght-normal.woff2";
import cyrillicFontUrl from "@helpra/ui/fonts/inter-cyrillic-wght-normal.woff2";
import type { DrawingText } from "../../contracts/review.js";
import { DRAWING_CAPTURE_FONT_FAMILY, embedDrawingFonts } from "../../review/drawing-fonts.js";
import { drawingTextContent, drawingTextStyle, drawingThemeColors } from "../../review/drawing-text-style.js";

const INTER_FONT_FACES_CSS = `@font-face {
  font-display: swap;
  font-family: "Inter";
  font-style: normal;
  font-weight: 100 900;
  src: url("./fonts/inter-cyrillic-wght-normal.woff2") format("woff2-variations"),
    url("./fonts/inter-cyrillic-wght-normal.woff2") format("woff2");
  unicode-range: U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116;
}
@font-face {
  font-display: swap;
  font-family: "Inter";
  font-style: normal;
  font-weight: 100 900;
  src: url("./fonts/inter-latin-wght-normal.woff2") format("woff2-variations"),
    url("./fonts/inter-latin-wght-normal.woff2") format("woff2");
  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329,
    U+2000-206F, U+2074, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
}`;

function isValidWoff2(bytes: Uint8Array): boolean {
  return bytes.length >= 48 &&
    bytes[0] === 0x77 && // 'w'
    bytes[1] === 0x4f && // 'O'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x32;   // '2'
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

async function verifyWoff2Decodable(bytes: Uint8Array): Promise<void> {
  if (typeof FontFace !== "function") return;
  const source = bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    : new Uint8Array(bytes).buffer;
  const face = new FontFace("HelpraDrawingProbe", source);
  await face.load();
}

async function resolveFontDataUrl(url: string, bypassCache: boolean): Promise<string> {
  if (url.startsWith("data:")) return url;
  const response = await fetch(url, { cache: bypassCache ? "no-store" : "default" });
  if (!response.ok) throw new Error(`Font asset request failed (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!isValidWoff2(bytes)) throw new Error("Font asset response is not a valid WOFF2 font");
  await verifyWoff2Decodable(bytes);
  return `data:font/woff2;base64,${bytesToBase64(bytes)}`;
}

async function defaultFetchDrawingFontsCss(bypassCache: boolean): Promise<string> {
  const [latin, cyrillic] = await Promise.all([
    resolveFontDataUrl(latinFontUrl, bypassCache),
    resolveFontDataUrl(cyrillicFontUrl, bypassCache),
  ]);
  return embedDrawingFonts(INTER_FONT_FACES_CSS, latin, cyrillic);
}

let drawingFontsPromise: Promise<string> | undefined;
let drawingFontsFailedOnce = false;
let drawingFontsLoader: (bypassCache: boolean) => Promise<string> = defaultFetchDrawingFontsCss;

/**
 * Loads Inter Latin + Cyrillic WOFF2 data URLs via repeatable HTTP fetch (or inline data:
 * URLs in the standalone site IIFE bundle), avoiding ES module-map rejection caching so
 * Retry snapshot always issues a fresh request after any network or corrupted-body failure.
 */
export function loadDrawingFontsCss(): Promise<string> {
  if (!drawingFontsPromise) {
    const bypassCache = drawingFontsFailedOnce;
    const attempt = drawingFontsLoader(bypassCache)
      .then((css) => {
        drawingFontsFailedOnce = false;
        return css;
      })
      .catch((error: unknown) => {
        drawingFontsFailedOnce = true;
        if (drawingFontsPromise === attempt) drawingFontsPromise = undefined;
        throw error;
      });
    drawingFontsPromise = attempt;
  }
  return drawingFontsPromise;
}

/** Test hook to inject a custom drawing font loader and clear cached state. */
export function setDrawingFontsLoaderForTest(
  loader?: (bypassCache: boolean) => Promise<string>,
): void {
  drawingFontsPromise = undefined;
  drawingFontsFailedOnce = false;
  drawingFontsLoader = loader ?? defaultFetchDrawingFontsCss;
}

export async function drawTextImage(
  context: CanvasRenderingContext2D,
  labels: DrawingText[],
  { width, height }: { width: number; height: number },
  theme: string,
) {
  if (!labels.length) return;
  const embeddedFonts = await loadDrawingFontsCss();
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  const foreign = document.createElementNS(ns, "foreignObject");
  foreign.setAttribute("width", "100%");
  foreign.setAttribute("height", "100%");
  const content = document.createElement("div");
  content.style.cssText = "position:relative;width:100%;height:100%;";
  const style = document.createElement("style");
  style.textContent = embeddedFonts;
  content.append(style);
  for (const label of labels) {
    const mark = document.createElement("div");
    Object.assign(mark.style, drawingTextStyle(label), {
      fontFamily: DRAWING_CAPTURE_FONT_FAMILY, color: drawingThemeColors(theme)[label.colorToken],
    });
    mark.textContent = drawingTextContent(label.text);
    content.append(mark);
  }
  foreign.append(content);
  svg.append(foreign);

  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await image.decode();
  context.drawImage(image, 0, 0);
}
