import { isCollection, isMap, isScalar, parseDocument } from "yaml";

const MAX_FRONTMATTER_LENGTH = 16 * 1024;
const MAX_FRONTMATTER_LINES = 256;
const frontmatterFence = /^---[ \t]*$/;

export function frontmatterEnd(lines: string[]): number {
  if (!frontmatterFence.test((lines[0] ?? '').replace(/^\uFEFF/, ''))) return 0;
  const body: string[] = [];
  let length = 0;
  for (const line of lines.slice(1, MAX_FRONTMATTER_LINES + 2)) {
    if (frontmatterFence.test(line)) {
      try {
        const { contents, errors } = parseDocument(body.join('\n'));
        if (errors.length || !isMap(contents) || !contents.items.length) return 0;
        const hasHeading = body.some(line => /^#{1,6}(?:\s|$)/.test(line));
        // With ATX-like comments, require a structured value or a known metadata field to
        // distinguish frontmatter from a thematic break and a Markdown section.
        const hasMetadata = contents.items.some(({ key, value }) =>
          isScalar(key) && typeof key.value === 'string' && (isCollection(value) ||
            ['name', 'title', 'description'].includes(key.value) && isScalar(value) && typeof value.value === 'string'));
        return !hasHeading || hasMetadata ? body.length + 2 : 0;
      } catch {
        return 0;
      }
    }
    length += line.length + 1;
    if (length > MAX_FRONTMATTER_LENGTH) return 0;
    body.push(line);
  }
  return 0;
}
