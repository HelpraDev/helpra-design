import { readFile } from 'node:fs/promises';
import { atomicProjectWrite } from './paths.js';

const FONT_ASSETS = ['inter-latin-wght-normal.woff2', 'inter-cyrillic-wght-normal.woff2', 'LICENSE', 'provenance.json', 'README.md'] as const;
export async function writeDemoFonts(root: string): Promise<void> {
  for (const name of FONT_ASSETS) await atomicProjectWrite(root, `assets/fonts/${name}`, await readFile(new URL(`./demo-assets/fonts/${name}`, import.meta.url)));
}
export const demoFontCss = `@font-face{font-family:Inter;font-style:normal;font-display:swap;font-weight:100 900;src:url('../assets/fonts/inter-latin-wght-normal.woff2') format('woff2-variations');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}@font-face{font-family:'Inter Cyrillic';font-style:normal;font-display:swap;font-weight:100 900;src:url('../assets/fonts/inter-cyrillic-wght-normal.woff2') format('woff2-variations');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}\n`;
