import { cssCompiler } from './compilers.js';
import type { Selector, SelectorComponent } from 'lightningcss';
import postcss, { type Rule } from 'postcss';
import type { DefaultTreeAdapterTypes as Tree } from 'parse5';
import { tokens } from '../search/query.js';

function selectorNodes(selector: string): Selector[] {
  let selectors: Selector[] = [];
  cssCompiler().transform({
    filename: 'selector.css',
    code: Buffer.from(`${selector}{--helpra-impact:0}`),
    visitor: { Rule: { style(rule) { selectors = rule.value.selectors; } } },
  });
  return selectors;
}

function ruleKey(rule: Rule): string {
  const parents = [];
  let parent = rule.parent;
  while (parent && parent.type !== 'root') {
    if (parent.type === 'atrule') parents.push(`@${parent.name} ${parent.params}`);
    else if (parent.type === 'rule') parents.push(parent.selector);
    parent = parent.parent;
  }
  return JSON.stringify([parents, rule.selector, rule.nodes.map(node => node.toString())]);
}

function reorderedRules(before: Map<string, string>, after: Map<string, string>): string[] {
  const positions = new Map([...after.keys()].map((key, index) => [key, index]));
  const retained = [...before.keys()].flatMap(key => {
    const position = positions.get(key);
    return position === undefined ? [] : [{ key, position }];
  });
  const moved = new Set<string>();
  let max = -1;
  for (const { key, position } of retained) {
    if (position < max) moved.add(key);
    max = Math.max(max, position);
  }
  let min = after.size;
  for (const { key, position } of retained.reverse()) {
    if (position > min) moved.add(key);
    min = Math.min(min, position);
  }
  return [...moved];
}

/** Undefined means the edit also changes non-selector CSS such as imports or font faces. */
export function changedCssSelectors(before: string, after: string): Selector[] | undefined {
  try {
    const parse = (source: string) => {
      const rules = new Map<string, string>();
      const occurrences = new Map<string, number>();
      const root = postcss.parse(source);
      const globals: string[] = [];
      root.walkAtRules(node => {
        if (!['media', 'supports', 'container', 'layer', 'scope'].includes(node.name) || !node.nodes) globals.push(node.toString());
      });
      root.walkRules(rule => {
        if (rule.parent?.type === 'rule' || rule.selector.includes('&')) globals.push(rule.toString());
        else {
          const key = ruleKey(rule);
          const occurrence = occurrences.get(key) ?? 0;
          occurrences.set(key, occurrence + 1);
          rules.set(JSON.stringify([key, occurrence]), rule.selector);
        }
      });
      return { rules, globals };
    };
    const old = parse(before), next = parse(after);
    if (JSON.stringify(old.globals) !== JSON.stringify(next.globals)) return undefined;
    const changed = [...old.rules].filter(([key]) => !next.rules.has(key)).concat([...next.rules].filter(([key]) => !old.rules.has(key)));
    const selectors = changed.map(([, selector]) => selector);
    for (const key of reorderedRules(old.rules, next.rules)) {
      const selector = next.rules.get(key);
      if (selector) selectors.push(selector);
    }
    return [...new Set(selectors)].flatMap(selectorNodes);
  } catch { return undefined; }
}

const isElement = (node: Tree.Node): node is Tree.Element => 'tagName' in node;
const elementParent = (node: Tree.Element) => node.parentNode && isElement(node.parentNode) ? node.parentNode : undefined;

function attributeMatches(node: Tree.Element, part: Extract<SelectorComponent, { type: 'attribute' }>): boolean {
  const attribute = node.attrs.find(attr => attr.name === part.name);
  if (!attribute) return false;
  if (!part.operation || part.namespace) return true;
  const { operator, value, caseSensitivity } = part.operation;
  const fold = caseSensitivity?.startsWith('ascii-case-insensitive') ? (text: string) => text.toLowerCase() : (text: string) => text;
  const actual = fold(attribute.value), expected = fold(value);
  switch (operator) {
    case 'equal': return actual === expected;
    case 'includes': return tokens(actual).includes(expected);
    case 'dash-match': return actual === expected || actual.startsWith(expected + '-');
    case 'prefix': return expected !== '' && actual.startsWith(expected);
    case 'suffix': return expected !== '' && actual.endsWith(expected);
    case 'substring': return expected !== '' && actual.includes(expected);
  }
}

function componentMatches(node: Tree.Element, part: SelectorComponent): boolean {
  switch (part.type) {
    case 'type': return node.tagName.toLowerCase() === part.name.toLowerCase();
    case 'id': return node.attrs.some(attr => attr.name === 'id' && attr.value === part.name);
    case 'class': return tokens(node.attrs.find(attr => attr.name === 'class')?.value).includes(part.name);
    case 'attribute': return attributeMatches(node, part);
    case 'pseudo-class':
      if (part.kind === 'root') return node.tagName === 'html';
      if (part.kind === 'not' && part.selectors.every(selector => selector.every(item => !['pseudo-class', 'pseudo-element'].includes(item.type)))) {
        return !part.selectors.some(selector => matchesCssSelector(node, selector));
      }
      if (part.kind === 'empty') return !node.childNodes.some(child => isElement(child) || 'value' in child && child.value.length);
      if (part.kind === 'first-child' || part.kind === 'last-child' || part.kind === 'only-child') {
        const siblings = node.parentNode?.childNodes.filter(isElement) ?? [];
        return part.kind === 'first-child' ? siblings[0] === node
          : part.kind === 'last-child' ? siblings.at(-1) === node : siblings.length === 1;
      }
      if (part.kind === 'is' || part.kind === 'where' || part.kind === 'any') return part.selectors.some(selector => matchesCssSelector(node, selector));
      // Runtime and structural pseudo-classes can become true after user input.
      return true;
    default: return true;
  }
}

export function matchesCssSelector(node: Tree.Element, selector: Selector, index = selector.length - 1): boolean {
  for (; index >= 0; index--) {
    const part = selector[index];
    if (!part) continue;
    if (part.type !== 'combinator') {
      if (!componentMatches(node, part)) return false;
      continue;
    }
    if (part.value === 'child') {
      const parent = elementParent(node);
      return Boolean(parent && matchesCssSelector(parent, selector, index - 1));
    }
    if (part.value === 'descendant') {
      for (let ancestor = elementParent(node); ancestor; ancestor = elementParent(ancestor)) {
        if (matchesCssSelector(ancestor, selector, index - 1)) return true;
      }
      return false;
    }
    if (part.value === 'next-sibling' || part.value === 'later-sibling') {
      const siblings = node.parentNode?.childNodes.filter(isElement) ?? [];
      const previous = siblings.slice(0, siblings.indexOf(node));
      return (part.value === 'next-sibling' ? previous.slice(-1) : previous).some(sibling => matchesCssSelector(sibling, selector, index - 1));
    }
  }
  return true;
}
