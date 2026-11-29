import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { DesignError, relativePathSchema } from '../contracts/common.js';
import { isForbiddenSourcePath } from './paths.js';

export const htmlFragmentAttr = 'data-helpra-component-src';
export const cssFragmentAttr = 'data-helpra-component-css';

export function htmlElements(source: string): Tree.Element[] {
  const elements: Tree.Element[] = [];
  const pending: Tree.Node[] = [parse(source, { sourceCodeLocationInfo: true })];
  while (pending.length) {
    const node = pending.pop();
    if (!node) break;
    if ('tagName' in node) elements.push(node);
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index--) {
      const child = node.childNodes[index];
      if (child) pending.push(child);
    }
  }
  return elements;
}

export function fragmentPath(node: Tree.Element): string | undefined {
  const attr = node.attrs.find(item => item.name === htmlFragmentAttr || item.name === cssFragmentAttr);
  if (!attr) return undefined;
  const html = attr.name === htmlFragmentAttr;
  const expectedTag = html ? 'template' : 'style';
  const valid = node.tagName === expectedTag && attr.value.startsWith('/') && !/[%"'<>]/.test(attr.value)
    && relativePathSchema.safeParse(attr.value.slice(1)).success && !isForbiddenSourcePath(attr.value.slice(1))
    && (html ? /\.fragment\.html$/ : /\.fragment\.css$/).test(attr.value);
  if (!valid || node.attrs.length !== 1 || !node.sourceCodeLocation?.endTag || node.childNodes.length ||
      ('content' in node && (node as Tree.Template).content.childNodes.length)) {
    throw new DesignError('invalid_input', 'A component include must be an empty template or style with one project-relative fragment reference', { field: attr.name });
  }
  return attr.value.slice(1);
}

export function expandHtmlFragments(source: string, read: (path: string) => string): string {
  const replacements = htmlElements(source).flatMap(node => {
    const file = fragmentPath(node);
    const location = node.sourceCodeLocation;
    if (!file || !location) return [];
    const content = read(file);
    if (file.endsWith('.css')) {
      if (/<\/style/i.test(content)) throw new DesignError('invalid_input', 'CSS fragment contains a closing style tag', { field: file });
      return [{ location, text: `<style>${content}</style>` }];
    }
    if (htmlElements(content).some(element => fragmentPath(element))) throw new DesignError('invalid_input', 'Nested HTML component includes are unsupported', { field: file });
    return [{ location, text: content }];
  });
  if (!replacements.length) return source;
  let result = '';
  let offset = 0;
  for (const { location, text } of replacements) {
    result += source.slice(offset, location.startOffset) + text;
    offset = location.endOffset;
    if (result.length > 8 * 1024 * 1024) throw new DesignError('resource_limit', 'Expanded HTML exceeds the preview source limit');
  }
  return result + source.slice(offset);
}
