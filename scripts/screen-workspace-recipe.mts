import { createHash } from 'node:crypto';
import type { ScreenNode, ScreenRecipe } from '../src/contracts/screen-recipe.js';
import { workspaceScreenId } from '../src/contracts/screen-workspace-template.js';
import { findWorkspaceShell, type SourceElement, type WorkspaceProject, type WorkspaceShell } from './screen-workspace-shells.mjs';

type Component = Exclude<ScreenNode, string>;
type Resolve = (id: string) => readonly string[] | undefined;
interface Span { start: number; end: number }
interface Text extends Span { kind: 'text'; value: string }
interface Slot extends Span { items: Item[] }
interface LocatedComponent extends Span { kind: 'component'; node: Component; parts: Text[]; slots: Slot[] }
type Item = Text | LocatedComponent;
type Section = 'shell' | 'navigation' | 'content' | 'fragment';
interface RestoredComponent { id: string; role: Section; parts: string[] }
export interface UnfoldedShell { original: string; definitions: RestoredComponent[] }

interface ComposedWorkspace {
  recipe: ScreenRecipe;
  family: WorkspaceShell['family'];
  unfolded?: UnfoldedShell;
}

function locate(nodes: ScreenNode[], start: number, resolve: Resolve): Slot {
  let end = start;
  const items = nodes.map((node): Item => {
    const start = end;
    if (typeof node === 'string') {
      end += node.length;
      return { kind: 'text', value: node, start, end };
    }
    const definition = resolve(node.use);
    if (!definition || definition.length !== (node.slots?.length ?? 0) + 1) {
      throw new Error(`Invalid component while locating workspace: ${node.use}`);
    }
    const slots: Slot[] = [];
    const parts = definition.map((value, index): Text => {
      const part: Text = { kind: 'text', value, start: end, end: end + value.length };
      end = part.end;
      const children = node.slots?.[index];
      if (children) {
        const slot = locate(children, end, resolve);
        slots.push(slot);
        end = slot.end;
      }
      return part;
    });
    return { kind: 'component', node, start, end, parts, slots };
  });
  return { start, end, items };
}

function sameSpan(first: Span, second: Span): boolean {
  return first.start === second.start && first.end === second.end;
}

function contains(container: Span, start: number, end: number): boolean {
  return container.start <= start && end <= container.end;
}

function rootOf(items: Item[], span: Span): LocatedComponent | undefined {
  return items.find((item): item is LocatedComponent => item.kind === 'component' && sameSpan(item, span));
}

function sliceItems(items: Item[], start: number, end: number, markup?: (value: string) => Component): ScreenNode[] {
  return items.flatMap((item): ScreenNode[] => {
    if (item.end <= start || end <= item.start) return [];
    if (item.kind === 'component') {
      if (!contains({ start, end }, item.start, item.end)) throw new Error(`Workspace boundary cuts component ${item.node.use}`);
      return [item.node];
    }
    const value = item.value.slice(Math.max(0, start - item.start), end - item.start);
    if (!value.includes('<')) return [value];
    if (!markup) throw new Error('Workspace boundary crosses static markup');
    return [markup(value)];
  });
}

function workspace(navigation: ScreenNode[], content: Component): Component {
  return { use: workspaceScreenId, slots: [navigation, [content]] };
}

function wrapSlot(host: LocatedComponent, slot: Slot, index: number, layout: WorkspaceShell): Component {
  const { navigation, content } = layout;
  const right = rootOf(slot.items, content);
  if (!rootOf(slot.items, navigation) || !right) {
    throw new Error('Workspace slot must have separate navigation and content components');
  }
  const slots = host.slots.map(entry => entry.items.map(original));
  slots[index] = [
    ...sliceItems(slot.items, slot.start, navigation.start),
    workspace(sliceItems(slot.items, navigation.start, content.start), right.node),
    ...sliceItems(slot.items, content.end, slot.end),
  ];
  return { ...host.node, slots };
}

function original(item: Item): ScreenNode {
  return item.kind === 'text' ? item.value : item.node;
}

function unfoldHost(host: LocatedComponent, layout: WorkspaceShell, html: string): { node: Component; unfolded: UnfoldedShell } {
  const definitions = new Map<string, RestoredComponent>();
  const items = host.parts.flatMap((part, index): Item[] => [part, ...(host.slots[index]?.items ?? [])]);
  const { shell, navigation, content } = layout;
  function define(role: Section, parts: string[], slots?: ScreenNode[][]): Component {
    const key = JSON.stringify(['unfolded-workspace', role, role === 'shell' ? host.node.use : null, parts]);
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
    const id = `${role === 'shell' ? host.node.use.replace(/-[0-9a-f]{24}$/u, '').slice(0, 52) : `workspace-${role}`}-${hash}`;
    definitions.set(id, { id, role, parts });
    return slots ? { use: id, slots } : { use: id };
  }
  const fragment = (value: string) => define('fragment', [value]);
  const within = (start: number, end: number) => sliceItems(items, start, end, fragment);
  function tags(element: SourceElement): string[] {
    if (!host.parts.some(part => contains(part, element.start, element.openEnd)) ||
        !host.parts.some(part => contains(part, element.closeStart, element.end))) {
      throw new Error(`Workspace wrapper is not independently recoverable from ${host.node.use}`);
    }
    return [html.slice(element.start, element.openEnd), html.slice(element.closeStart, element.end)];
  }
  function restore(role: 'navigation' | 'content', element: SourceElement): Component {
    return rootOf(items, element)?.node ?? define(role, tags(element), [within(element.openEnd, element.closeStart)]);
  }
  // A named migration template can own its children's tags. Keep those tags at the same DOM depth.
  const pair = workspace([restore('navigation', navigation), ...within(navigation.end, content.start)], restore('content', content));
  const node = define('shell', tags(shell), [[
    ...within(shell.openEnd, navigation.start), pair, ...within(content.end, shell.closeStart),
  ]]);
  return { node, unfolded: { original: host.node.use, definitions: [...definitions.values()] } };
}

export function composeWorkspaceShell(project: WorkspaceProject, width: number, html: string, recipe: ScreenRecipe, resolve: Resolve): ComposedWorkspace | undefined {
  const layout = findWorkspaceShell(project, width, html);
  if (!layout) return;
  let unfolded: UnfoldedShell | undefined;
  let installed = false;
  const rewrite = (item: Item): ScreenNode => {
    if (item.kind === 'text' || !contains(item, layout.shell.start, layout.shell.end)) return original(item);
    if (!sameSpan(item, layout.shell)) return { ...item.node, slots: item.slots.map(slot => slot.items.map(rewrite)) };
    installed = true;
    const slotIndex = item.slots.findIndex(slot => contains(slot, layout.navigation.start, layout.content.end));
    const slot = item.slots[slotIndex];
    if (slot) return wrapSlot(item, slot, slotIndex, layout);
    const restored = unfoldHost(item, layout, html);
    unfolded = restored.unfolded;
    return restored.node;
  };
  const body = locate(recipe.body, 0, resolve).items.map(rewrite);
  if (!installed) throw new Error(`Missing legacy container for ${layout.family}`);
  return { recipe: { ...recipe, body }, family: layout.family, unfolded };
}
