import { z } from 'zod';
import { threadCoreSchema } from '../../src/contracts/review.js';
import type { DesignScenario } from './fixture.js';
import { captureSchema, renderSchema } from './schemas.js';

export const threadSchema = threadCoreSchema.extend({ originalCapture: captureSchema.optional() });
export const commentsSchema = z.object({
  contentRevision: z.string(),
  threads: z.array(z.object({ thread: threadSchema, anchorStatus: z.object({ status: z.enum(['exact', 'candidate', 'missing', 'ambiguous']) }).passthrough() })),
}).passthrough();

export async function createComment(design: DesignScenario, artboardId = 'artboard-landing-desktop', nodeId = 'hero-primary', instanceId?: string): Promise<z.infer<typeof threadSchema>> {
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId }, renderSchema);
  if (render.status !== 'ready') throw new Error(`Canonical fixture render is ${render.status}: ${render.diagnostics.map((item) => item.code).join(', ')}`);
  return design.client.operation('design_create_comment', {
    workingCopyId: design.workingCopyId,
    target: { projectId: design.projectId, artboardId, kind: 'node', nodeId, ...(instanceId ? { instanceId } : {}) },
    changeScope: { kind: 'variant', componentId: 'component-button', variant: 'primary' },
    observed: { contentRevision: render.contentRevision, renderId: render.renderId, theme: render.theme, viewport: render.viewport, scenario: render.scenario, scroll: { x: 0, y: 0 } },
    body: 'Increase primary button corner radius consistently across the project.',
  }, threadSchema);
}
