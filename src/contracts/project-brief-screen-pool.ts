import { z } from 'zod';
import { idSchema } from './common.schemas.js';
import { SCREEN_CONSTANTS_PATH } from './screen-constants.js';
import { DesignError } from './design-error.js';
import { screenDocumentId, screenPalette, screenStylesId, type ScreenPaletteSlot } from './screen-palette.js';
import type { ScreenNode } from './screen-recipe.js';

export const SCREEN_PUBLIC_POOL_PATH = 'components/screen-pool.json';
export const SCREEN_ARCHIVE_SHARD_PATTERN = 'components/archive-pool-XX.json';
export const SCREEN_RECIPE_SUFFIX = '.screen.json';

const slot = z.strictObject({
 label: z.string().max(200),
 kind: z.enum(['text', 'components']),
});
const poolItem = z.strictObject({
 id: idSchema,
 label: z.string().max(200),
 slots: z.array(slot).max(12),
});
export type ScreenPoolItemSummary = z.infer<typeof poolItem>;

const exampleText = z.string().max(200);
const exampleNode: z.ZodType<ScreenNode> = z.lazy(() => z.union([exampleText, exampleComponent]));
const exampleComponent = z.strictObject({
 use: idSchema,
 slots: z.array(z.array(exampleNode).max(12)).max(12).optional(),
});
export const screenCompositionBriefSchema = z.discriminatedUnion('mode', [
 z.strictObject({ mode: z.literal('legacy') }),
 z.strictObject({
  mode: z.literal('component-pool-v1'),
  publicPoolPath: z.literal(SCREEN_PUBLIC_POOL_PATH),
  constantsPath: z.literal(SCREEN_CONSTANTS_PATH).optional(),
  recipeSuffix: z.literal(SCREEN_RECIPE_SUFFIX),
  archiveShardPattern: z.literal(SCREEN_ARCHIVE_SHARD_PATTERN),
  publicComponents: z.array(poolItem).max(64).optional(),
  example: z.strictObject({
   operation: z.literal('design_mutate_topology'),
   kind: z.literal('create'),
   entity: z.literal('artboard'),
   value: z.strictObject({
    name: z.string().max(200),
    composition: z.strictObject({
     schemaVersion: z.literal(1),
     body: z.tuple([exampleComponent]),
    }),
   }),
  }).optional(),
 }),
]);

const poolParts = z.record(z.string(), z.array(z.string()).min(1));
const publicItems: ReadonlyArray<{ id: string; label: string; slots: readonly ScreenPaletteSlot[] }> = [
 ...screenPalette,
 { id: screenDocumentId, label: 'HTML-документ', slots: [{ label: 'Содержимое страницы' }] },
 { id: screenStylesId, label: 'Стили компонентов', slots: [] },
];

export function summarizeScreenPool(value: unknown): ScreenPoolItemSummary[] {
 const pool = poolParts.safeParse(value);
 if (!pool.success) throw new DesignError('invalid_input', 'Пул компонентов экрана содержит ошибку.');
 const available: ScreenPoolItemSummary[] = [];
 for (const { id, label, slots } of publicItems) {
  if (!Object.hasOwn(pool.data, id)) continue;
  if (pool.data[id]?.length !== slots.length + 1) {
   throw new DesignError('invalid_input', `Число слотов не соответствует компоненту: ${id}`);
  }
  available.push({ id, label, slots: slots.map(slot => ({
   label: slot.label,
   kind: slot.defaultText === undefined ? 'components' : 'text',
  })) });
 }
 if (Object.keys(pool.data).length !== available.length) {
  throw new DesignError('invalid_input', 'В пуле есть компонент без описания в палитре.');
 }
 return available;
}
