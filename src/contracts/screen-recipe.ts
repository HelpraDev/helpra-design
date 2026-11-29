import { DesignError } from './design-error.js';

export type ScreenNode = string | { use: string; slots?: ScreenNode[][] };
export interface ScreenRecipe { schemaVersion: 1; body: ScreenNode[] }
export type ScreenPool = Record<string, string[]>;
export interface ScreenTextRange { start: number; end: number }
interface TextRun extends ScreenTextRange { nodes: ScreenNode[]; first: number; last: number }

function invalid(message: string): never {
  throw new DesignError('invalid_screen_composition', message);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseScreenRecipe(input: unknown): ScreenRecipe {
  if (!record(input) || input.schemaVersion !== 1 || Object.keys(input).length !== 2) {
    return invalid('Ожидается композиция экрана версии 1.');
  }
  let remaining = 200_000;
  let usesComponent = false;
  function readList(value: unknown, depth: number): ScreenNode[] {
    if (!Array.isArray(value) || depth > 256 || value.length > remaining) {
      return invalid('Некорректный или слишком большой список элементов экрана.');
    }
    remaining -= value.length;
    return value.map((node: unknown) => {
      if (typeof node === 'string' && !node.includes('<')) return node;
      if (!record(node) || typeof node.use !== 'string' || !node.use.length || node.use.length > 256
          || Object.keys(node).some(key => key !== 'use' && key !== 'slots')) {
        return invalid('Выберите компонент из общего пула. Для подписи используйте текст.');
      }
      usesComponent = true;
      if (node.slots === undefined) return { use: node.use };
      if (!Array.isArray(node.slots) || node.slots.length > remaining) return invalid('Некорректные слоты компонента.');
      remaining -= node.slots.length;
      return { use: node.use, slots: node.slots.map((slot: unknown) => readList(slot, depth + 1)) };
    });
  }
  const body = readList(input.body, 0);
  if (!usesComponent) return invalid('Добавьте в макет хотя бы один компонент.');
  return { schemaVersion: 1, body };
}

export function screenComponentIds(recipe: ScreenRecipe): Set<string> {
  const ids = new Set<string>();
  function collect(nodes: ScreenNode[]): void {
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      ids.add(node.use);
      node.slots?.forEach(collect);
    }
  }
  collect(recipe.body);
  return ids;
}

type Definition = (id: string) => readonly string[] | undefined;

export function renderScreen(recipe: unknown, definition: Definition): string {
  return expandScreen(parseScreenRecipe(recipe), definition);
}

export function traceScreenText(recipe: unknown, definition: Definition): { recipe: ScreenRecipe; html: string; runs: TextRun[] } {
  const parsed = parseScreenRecipe(recipe);
  const runs: TextRun[] = [];
  return { recipe: parsed, html: expandScreen(parsed, definition, runs), runs };
}

export function screenTextRunAt<T extends ScreenTextRange>(ranges: readonly T[], target: ScreenTextRange): T | undefined {
  let lower = 0, upper = ranges.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    const range = ranges[middle];
    if (range && range.start <= target.start) lower = middle + 1;
    else upper = middle;
  }
  const range = ranges[lower - 1];
  return range && target.end > target.start && target.end <= range.end ? range : undefined;
}

function expandScreen({ body }: ScreenRecipe, definition: Definition, runs?: TextRun[]): string {
  const pieces: string[] = [];
  let length = 0;
  function append(value: string): void {
    length += value.length;
    if (length > 8 * 1024 * 1024) invalid('Собранный макет превышает допустимый размер.');
    pieces.push(value);
  }
  function expand(nodes: ScreenNode[]): void {
    for (const [index, node] of nodes.entries()) {
      if (typeof node === 'string') {
        const start = length;
        append(node);
        if (runs) {
          const previous = runs.at(-1);
          if (previous?.nodes === nodes && previous.last + 1 === index) {
            previous.end = length;
            previous.last = index;
          } else runs.push({ start, end: length, nodes, first: index, last: index });
        }
        continue;
      }
      const parts = definition(node.use);
      if (!parts) invalid(`Компонент отсутствует в общем пуле: ${node.use}`);
      const slots = node.slots ?? [];
      if (parts.length !== slots.length + 1) invalid(`Число слотов не соответствует компоненту: ${node.use}`);
      parts.forEach((part, index) => {
        append(part);
        const slot = slots[index];
        if (slot) expand(slot);
      });
    }
  }
  expand(body);
  return pieces.join('');
}
