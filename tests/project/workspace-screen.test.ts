import { expect, test } from 'vitest';
import { screenCompositionBriefSchema, summarizeScreenPool } from '../../src/contracts/project-brief-screen-pool.js';
import { publicScreenPool } from '../../src/contracts/screen-palette.js';
import { renderScreen } from '../../src/contracts/screen-recipe.js';
import { workspaceScreen } from '../../src/contracts/screen-workspace-template.js';

test('the workspace starter uses the two-slot public composition and renders editable material', () => {
 const starter = workspaceScreen(summarizeScreenPool(publicScreenPool).map(item => item.id));
 expect(starter?.use).toBe('helpra.workspace-screen');
 expect(publicScreenPool['helpra.workspace-screen']).toEqual(['', '', '']);
 expect(starter?.slots?.map(slot => slot.length)).toEqual([1, 1]);
 const composition = { schemaVersion: 1, body: [starter] };
 expect(screenCompositionBriefSchema.safeParse({
  mode: 'component-pool-v1', publicPoolPath: 'components/screen-pool.json', recipeSuffix: '.screen.json',
  archiveShardPattern: 'components/archive-pool-XX.json',
  example: { operation: 'design_mutate_topology', kind: 'create', entity: 'artboard',
   value: { name: 'Рабочий экран Helpra', composition } },
 }).success).toBe(true);
 const html = renderScreen(composition, id => publicScreenPool[id]);
 expect(html.match(/aria-current="page"/g)).toHaveLength(1);
 expect(html).toContain('Обращения');
 expect(html).toContain('Основное пространство');
 expect(html).toContain('Свернуть или развернуть боковую панель');
 expect(html).not.toMatch(/<select\b|\stitle=/i);
 expect(html).toContain('Обновить цены доставки');
 expect(workspaceScreen(Object.keys(publicScreenPool).filter(id => id !== 'helpra.workspace-area'))).toBeUndefined();
});
