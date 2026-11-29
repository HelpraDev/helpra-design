import { randomUUID } from 'node:crypto';
import { test, expect, fileChange } from './fixture.js';
import { applySchema, validationSchema, validationLimitations } from './schemas.js';
import { createComment, threadSchema } from './comments.js';

test('new human message invalidates an old persisted validation even at the same source revision; fresh validation can address', async ({ design }) => {
  const thread = await createComment(design);
  const scope = { kind: 'variant', componentId: 'component-button', variant: 'primary' };
  const changes = [await fileChange(design.projectRoot, 'components/button/button.css', (source) => source + '\n.hd-button[data-component-variant="primary"]{border-radius:24px}\n')];
  const applied = await design.agent.operation('design_apply_changes', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, changes, changeScope: scope, threadRefs: [{ threadId: thread.id, threadVersion: thread.threadVersion }] }, applySchema);
  const validationInput = { workingCopyId: design.workingCopyId, contentRevision: applied.contentRevision, scope, artboardIds: ['artboard-landing-desktop', 'artboard-app-desktop', 'artboard-admin-desktop'], visual: true };
  const old = await design.agent.operation('design_validate', validationInput, validationSchema);
  expect(old.passed, JSON.stringify(old.checks.map(({ name, status }) => ({ name, status })))).toBe(true);
  const reply = await design.client.operation('design_reply_comment', { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Recheck current primary rendering before addressing.' }, threadSchema);
  const addressedInput = { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: reply.threadVersion, contentRevision: applied.contentRevision, validationId: old.id, captureIds: old.captureIds, summary: 'Primary radius updated and representative canvases captured.', limitations: validationLimitations(old) };
  await design.agent.failure('design_mark_addressed', addressedInput, 409, ['validation_stale']);
  const fresh = await design.agent.operation('design_validate', validationInput, validationSchema);
  expect(fresh.passed).toBe(true);
  const addressed = await design.agent.operation('design_mark_addressed', { ...addressedInput, validationId: fresh.id, captureIds: fresh.captureIds, limitations: validationLimitations(fresh) }, threadSchema);
  expect(addressed.status).toBe('addressed');
  expect(addressed.addressed?.contentRevision).toBe(applied.contentRevision);
});
