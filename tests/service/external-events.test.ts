import { expect, test } from 'vitest';
import { z } from 'zod';
import { projectEventSchema } from '../../src/contracts/project-events.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { result } from '../fixtures/external-account.js';

test('serves scoped snapshot pagination and retains the actor and old status after rename and account deactivation', async () => {
  const fx = await externalEditorFixture();
  try {
    const admin = await fx.session('admin');
    const designer = await fx.session('designer');
    const developer = await fx.session('developer');
    const copy = { workingCopyId: fx.a.workingCopyId };
    const artboardId = 'artboard-landing-desktop';
    const get = () => fx.success('design_get_artboard_workflow', copy, designer.headers);
    const change = async (statusId: string, operationId: string) => {
      const current = await get();
      return fx.success('design_set_artboard_workflow', { ...copy, statusId, operationId, artboardIds: [artboardId],
        expectedRevision: current.contentRevision, expectedReviewRevision: current.reviewRevision, expectedWorkflowVersion: current.workflowVersion }, designer.headers);
    };
    await change('approved', 'first-event');
    const second = await change('needs_rework', 'second-event');
    const route = `/api/external/projects/${fx.a.projectKey}/events`;
    const selector = '?entityKind=artboard&entityId=' + artboardId + '&actions=artboard_status_changed&limit=1';
    const schema = z.object({ items: z.array(projectEventSchema), nextCursor: z.string().optional(), importedBaseline: z.string() });
    const first = result(await fx.raw(route + selector, developer.headers), schema);
    expect(first.items[0]).toMatchObject({ actorId: fx.memberIds.designer, actorDisplay: 'designer', actorKind: 'human', channel: 'http',
      operationId: 'second-event', from: { category: 'approved', color: 'green' }, to: { category: 'needs_rework' } });
    expect(first.nextCursor).toBeTruthy();
    const next = selector + '&after=' + encodeURIComponent(first.nextCursor ?? '');
    expect((await fx.raw(route + next, admin.headers)).status).toBe(409);
    expect((await fx.raw(route + next.replace('artboard_status_changed', 'entity_deleted'), developer.headers)).status).toBe(409);
    expect((await fx.raw(`/api/external/projects/${fx.b.projectKey}/events`, developer.headers)).status).toBe(404);
    expect((await fx.raw(route)).status).toBe(401);
    await fx.success('design_manage_workflow_statuses', { ...copy, statusId: 'approved', action: 'update', operationId: 'rename-approval',
      name: 'Accepted', color: 'blue', expectedWorkflowVersion: second.workflowVersion }, designer.headers);
    await change('approved', 'third-event');
    const continued = result(await fx.raw(route + next, developer.headers), schema);
    expect(continued.items[0]).toMatchObject({ operationId: 'first-event', to: { name: 'Одобрено', color: 'green' } });
    expect(continued.items[0]?.seq).toBeLessThan(first.items[0]?.seq ?? 0);
    expect(continued.nextCursor).toBeUndefined();
    await fx.store.account({ action: 'disablePerson', userId: fx.memberIds.designer, actorId: fx.memberIds.admin, version: 1, now: Date.now() });
    expect((await fx.raw(route, designer.headers)).status).toBe(401);
    const history = await fx.success('design_list_project_events', { ...copy, entityId: artboardId }, admin.headers);
    expect(history.items.map(item => item.actorDisplay)).toEqual(['designer', 'designer', 'designer']);
    expect(history.items[0]).toMatchObject({ operationId: 'third-event', to: { name: 'Accepted', color: 'blue' } });
    expect(history.items[2]).toMatchObject({ operationId: 'first-event', at: continued.items[0]?.at, to: { name: 'Одобрено', color: 'green' } });
  } finally { await fx.close(); }
});
