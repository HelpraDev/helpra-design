import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getTopology } from '../../src/project/format.js';
import { expectTabFocus, focusThemes } from '../fixtures/focus-styles.js';
import { expect, test } from './fixture.js';
import { applySchema } from './schemas.js';

for (const theme of focusThemes) {
  test(`annotation property fields show their inset Tab focus in ${theme}`, async ({ page, design }) => {
    const { workingCopyId, workspace } = design;
    const name = 'Annotation focus';
    const canvasId = 'canvas-landing';
    const created = await design.client.operation('design_mutate_topology', {
      kind: 'create', entity: 'page', parentId: canvasId, value: { name },
      workingCopyId, expectedRevision: design.contentRevision, operationId: randomUUID(),
    }, applySchema);
    const topology = await getTopology(workspace, workingCopyId);
    const pageId = topology.pages.find(entry => entry.value.name === name)?.value.id;
    if (!pageId) throw new Error('Missing the owned annotation fixture page.');
    const seeded = await design.agent.operation('design_mutate_annotation', {
      kind: 'create', pageId, workingCopyId, operationId: randomUUID(), expectedRevision: created.contentRevision,
      value: { kind: 'text', text: 'Annotation focus example', position: { x: 0, y: 0 },
        width: 240, fontSize: 16, weight: 400, italic: false, textColor: '#827873' },
    }, applySchema.extend({ annotationId: z.string() }));

    await page.addInitScript(theme => localStorage.setItem('helpra-design-ui-theme', theme), theme);
    await page.goto(`${design.controlOrigin}/?workingCopyId=${workingCopyId}&canvasId=${canvasId}&pageId=${pageId}`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.getByRole('button', { name: 'Масштаб', exact: true }).click();
    await page.getByRole('button', { name: 'По экрану', exact: true }).click();
    await page.locator(`[data-annotation-id="${seeded.annotationId}"]`).click();
    await page.getByRole('button', { name: 'Свойства', exact: true }).click();
    const properties = page.locator('.annotation-properties');
    const textarea = properties.getByRole('textbox', { name: 'Текст объекта', exact: true });
    const position = properties.getByRole('spinbutton', { name: 'X', exact: true });
    await expectTabFocus(textarea, theme, { name: 'annotation-textarea' });
    await expectTabFocus(position, theme, { name: 'annotation-input' });
    await expect(textarea).toHaveCSS('box-shadow', 'none');
  });
}
