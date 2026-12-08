export function normalizeGuideText(text: string): string {
 return text.replace(/\r\n?/g, '\n');
}
