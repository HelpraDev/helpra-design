import { readFile } from 'node:fs/promises';

const subsets = {
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  cyrillic: 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116',
};

export async function screenFontStyles(): Promise<string> {
  const asset = (name: string) => new URL(`./demo-assets/fonts/${name}`, import.meta.url);
  const [license, ...faces] = await Promise.all([
    readFile(asset('LICENSE'), 'utf8'),
    ...Object.entries(subsets).map(async ([subset, range]) => {
      const bytes = await readFile(asset(`inter-${subset}-wght-normal.woff2`));
      return `@font-face{font-family:"Helpra Screen Inter";font-style:normal;font-display:swap;font-weight:100 900;src:url("data:font/woff2;base64,${bytes.toString('base64')}") format("woff2");unicode-range:${range}}\n`;
    }),
  ]);
  return `/*\n${license}\n*/\n${faces.join('')}`;
}
