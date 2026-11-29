import { html, parse, type DefaultTreeAdapterTypes as Dom } from 'parse5';
import type { ScreenNode, ScreenRecipe } from '../contracts/screen-recipe.js';

type Component = Exclude<ScreenNode, string>;
interface MappedScreen { recipe?: ScreenRecipe; components: number; omitted: string[]; reason?: 'format' | 'encoding' | 'limit' }

const MAX_HTML_BYTES = 512 * 1024;
const MAX_NODES = 6_000;
const MAX_DEPTH = 48;
const wrappers = new Set(['main', 'div', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'form']);
const inline = new Set(['span', 'strong', 'b', 'em', 'i', 'small', 'mark', 'code', 'a', 'br']);
const textElements = new Map([['h1', 'heading'], ['h2', 'subheading'], ['p', 'text']]);
const statusTones = ['neutral', 'success', 'warning', 'danger'] as const;
const utf8 = new TextDecoder('utf-8', { fatal: true });
class MappingLimit extends Error {}

const isElement = (node: Dom.Node): node is Dom.Element => 'tagName' in node;
const attribute = (node: Dom.Element, name: string): string | undefined => node.attrs.find(attr => attr.name === name)?.value;
const has = (node: Dom.Element, ...names: string[]): boolean => names.some(name => attribute(node, name) !== undefined);
const classes = (node: Dom.Element): string[] => attribute(node, 'class')?.split(/\s+/) ?? [];
const singleLine = (value: string): string => value.replace(/[\t\r\n\f ]+/g, ' ').trim();
const escaped = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const hidden = (node: Dom.Element): boolean => has(node, 'hidden', 'inert')
  || attribute(node, 'aria-hidden')?.toLowerCase() === 'true'
  || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attribute(node, 'style') ?? '');

function unavailable(reason: NonNullable<MappedScreen['reason']>): MappedScreen {
  return { components: 0, omitted: [], reason };
}

/** Interpret a limited set of static, visible HTML patterns. Source attributes never become markup. */
export function mapImportedScreen(filename: string, bytes: Uint8Array, available: ReadonlyMap<string, number>): MappedScreen {
  if (!/\.html?$/i.test(filename)) return unavailable('format');
  if (bytes.byteLength > MAX_HTML_BYTES) return unavailable('limit');
  let source: string;
  try { source = utf8.decode(bytes); } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return unavailable('encoding');
  }
  const document = parse(source, { scriptingEnabled: false });
  const root = document.childNodes.find(node => isElement(node) && node.tagName === 'html');
  const body = root && isElement(root) ? root.childNodes.find(node => isElement(node) && node.tagName === 'body') : undefined;
  if (!body || !isElement(body)) return { components: 0, omitted: [] };
  if (hidden(body)) return { components: 0, omitted: ['body'] };
  const omitted = new Set<string>();
  let remaining = MAX_NODES;
  function visit(depth: number): void {
    if (depth > MAX_DEPTH || --remaining < 0) throw new MappingLimit();
  }
  function omit(tag: string): [] {
    omitted.add(tag.length <= 48 ? tag : 'прочие элементы');
    return [];
  }
  function component(kind: string, ...slots: ScreenNode[][]): Component[] {
    const use = `helpra.${kind}`;
    if (available.get(use) !== slots.length) return omit(`компонент «${use}»`);
    return [{ use, slots }];
  }
  function label(kind: string, text: string): Component[] {
    const value = singleLine(text);
    return value ? component(kind, [escaped(value)]) : [];
  }
  function textOf(nodes: Dom.Node[], depth: number): string {
    const parts: string[] = [];
    for (const node of nodes) {
      visit(depth);
      if ('value' in node) parts.push(node.value);
      else if (isElement(node)) {
        if (node.namespaceURI !== html.NS.HTML || hidden(node) || !inline.has(node.tagName)) {
          omit(node.tagName);
          continue;
        }
        parts.push(node.tagName === 'br' ? ' ' : textOf(node.childNodes, depth + 1));
      }
    }
    return parts.join('');
  }
  function field(control: Dom.Element, text: string): Component[] {
    const name = singleLine(text);
    if (hidden(control) || !name || has(control, 'disabled', 'readonly') || attribute(control, 'aria-disabled') === 'true') return omit(control.tagName);
    if (control.tagName === 'textarea') {
      const value = control.childNodes.map(node => 'value' in node ? node.value : '').join('');
      return component('textarea', [escaped(name)], value ? [escaped(value)] : []);
    }
    const kind = attribute(control, 'type')?.toLowerCase() ?? 'text';
    if (kind !== 'text' || attribute(control, 'value')) return omit(control.tagName);
    return component('input', [escaped(name)]);
  }
  function wrappedField(node: Dom.Element, depth: number): Component[] {
    const controls = node.childNodes.filter(child => isElement(child) && ['input', 'textarea'].includes(child.tagName));
    const control = controls[0];
    if (controls.length !== 1 || !control || !isElement(control)) return omit('label');
    const name = attribute(control, 'aria-label') ?? textOf(node.childNodes.filter(child => child !== control), depth + 1);
    return field(control, name);
  }
  function list(node: Dom.Element, depth: number): Component[] {
    const rows = node.childNodes.flatMap(child => {
      visit(depth + 1);
      if (!isElement(child)) return [];
      if (child.tagName !== 'li' || hidden(child)) return omit(child.tagName);
      const text = singleLine(textOf(child.childNodes, depth + 2));
      return text ? component('list-row', [escaped(text)], []) : omit('li');
    });
    return rows.length ? component('list', rows) : [];
  }
  function mapNode(node: Dom.Node, depth: number): Component[] {
    visit(depth);
    if ('value' in node) return label('text', node.value);
    if (!isElement(node)) return [];
    const tag = node.tagName;
    if (node.namespaceURI !== html.NS.HTML || hidden(node)) return omit(tag);
    const textKind = textElements.get(tag);
    if (textKind) return label(textKind, textOf(node.childNodes, depth + 1));
    if (tag === 'ul') return list(node, depth);
    if (tag === 'label') return wrappedField(node, depth);
    if (tag === 'input' || tag === 'textarea') return field(node, attribute(node, 'aria-label') ?? '');
    const styles = classes(node);
    if (tag === 'button') {
      if (has(node, 'disabled') || attribute(node, 'aria-disabled') === 'true') return omit(tag);
      const kind = styles.some(style => style === 'helpra-button--primary' || style === 'hd-screen-button--primary') ? 'button-primary' : 'button-secondary';
      const text = textOf(node.childNodes, depth + 1) || attribute(node, 'aria-label') || '';
      return label(kind, text);
    }
    if (tag === 'span') {
      const tone = statusTones.find(tone => styles.includes(`helpra-badge--${tone}`) || styles.includes(`hd-screen-status--${tone}`));
      if (tone || attribute(node, 'role') === 'status') return label(`status-${tone ?? 'neutral'}`, textOf(node.childNodes, depth + 1));
    }
    if (wrappers.has(tag)) {
      const children = node.childNodes.flatMap(child => mapNode(child, depth + 1));
      const surface = ['card', 'panel', 'actions'].find(kind => styles.includes(`hd-screen-${kind}`) || styles.includes(`helpra-${kind}`));
      if (!surface || !children.length) return children;
      const mapped = component(surface, children);
      return mapped.length ? mapped : children;
    }
    return omit(tag);
  }
  function componentCount(nodes: ScreenNode[]): number {
    return nodes.reduce((count, node) => typeof node === 'string' ? count :
      count + 1 + (node.slots?.reduce((total, slot) => total + componentCount(slot), 0) ?? 0), 0);
  }
  try {
    const blocks = body.childNodes.flatMap(node => mapNode(node, 0));
    const components = componentCount(blocks);
    const content = components && available.get('helpra.layout') === 1 ? component('layout', blocks) : blocks;
    return { components, omitted: [...omitted], ...(components > 0 ? { recipe: { schemaVersion: 1, body: content } } : {}) };
  } catch (error) {
    if (error instanceof MappingLimit) return unavailable('limit');
    throw error;
  }
}
