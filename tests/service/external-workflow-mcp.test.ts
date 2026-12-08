import { ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { projectEventsSchema } from '../../src/contracts/project-events.js';
import { workflowCatalogSchema } from '../../src/contracts/workflow.js';
import { result } from '../fixtures/external-account.js';
import { externalEditorFixture } from '../fixtures/external-editor.js';
import { externalMcp, openExternalMcp } from '../fixtures/external-mcp.js';

const reads = ['design_list_workflow_statuses', 'design_get_artboard_workflow', 'design_list_project_events'];
const editorTools = ['design_manage_workflow_statuses', 'design_list_trash', 'design_restore_entity'];
const assignment = 'design_set_artboard_workflow';
const workflowNames = new Set([...reads, ...editorTools, assignment]);
const toolListSchema = z.object({ result: z.object({ tools: z.array(ToolSchema) }) });

test('discovers documented, valid workflow tools and applies project and scope policy to calls', async () => {
  const fx = await externalEditorFixture();
  try {
    const copy = { workingCopyId: fx.a.workingCopyId };
    const toolsFor = async (mcp: Awaited<ReturnType<typeof openExternalMcp>>) => {
      const response = await mcp.request('tools/list');
      const { tools } = toolListSchema.parse(JSON.parse(response.body)).result;
      for (const tool of tools) {
        expect(tool.description?.trim(), tool.name).toBeTruthy();
        expect(tool.description, tool.name).not.toContain('Helpra Design operation:');
      }
      return tools.filter(tool => workflowNames.has(tool.name));
    };
    const opens = await Promise.all((['admin', 'designer', 'client', 'developer'] as const).map(role => externalMcp(fx, role)));
    const [admin, designer, client, developer] = opens;
    if (!admin || !designer || !client || !developer) throw new Error('Missing MCP fixtures.');
    const [adminTools, designerTools, clientTools, developerTools] = await Promise.all(opens.map(toolsFor));
    expect(adminTools?.map(tool => tool.name).sort()).toEqual([...workflowNames].sort());
    expect(designerTools?.map(tool => tool.name).sort()).toEqual([...workflowNames].sort());
    expect(clientTools?.map(tool => tool.name).sort()).toEqual([...reads, assignment].sort());
    expect(developerTools?.map(tool => tool.name).sort()).toEqual([...reads].sort());
    const validator = new AjvJsonSchemaValidator();
    const validators = new Map(adminTools?.map(tool => {
      expect(tool.inputSchema.properties, tool.name).toHaveProperty('workingCopyId');
      return [tool.name, validator.getValidator(tool.inputSchema)];
    }));
    const creation = { ...copy, action: 'create', name: 'Ready to publish', category: 'approved', color: '#335577',
      operationId: 'wf-mcp-create', expectedWorkflowVersion: 1 };
    const validate = validators.get('design_manage_workflow_statuses');
    expect(validate?.(creation)).toMatchObject({ valid: true });
    expect(validate?.({ ...creation, statusId: 'unexpected' })).toMatchObject({ valid: false });
    expect(validate?.({ ...creation, action: 'reorder' })).toMatchObject({ valid: false });
    expect(adminTools?.find(tool => tool.name === 'design_manage_workflow_statuses')?.inputSchema.properties)
      .toMatchObject({ name: expect.any(Object), statusId: expect.any(Object), replacementStatusId: expect.any(Object), statusIds: expect.any(Object) });
    expect(await client.call('design_manage_workflow_statuses', creation)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const created = await designer.call('design_manage_workflow_statuses', creation);
    const catalog = workflowCatalogSchema.parse(created.data);
    const status = catalog.statuses.find(item => item.name === creation.name);
    if (!status) throw new Error('Missing custom status.');
    const web = await fx.session('designer');
    const version = await fx.success('design_get_artboard_workflow', copy, web.headers);
    const artboardId = 'artboard-landing-desktop';
    const update = { ...copy, artboardIds: [artboardId], statusId: status.statusId, operationId: 'wf-mcp-assign',
      expectedRevision: version.contentRevision, expectedReviewRevision: version.reviewRevision, expectedWorkflowVersion: catalog.workflowVersion };
    expect(await developer.call(assignment, update)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await client.call(assignment, { ...update, statusId: 'pending_approval' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await client.call(assignment, update)).toMatchObject({ ok: true, data: { items: [{ statusId: status.statusId, updatedBy: 'client' }] } });
    const readOnly = await openExternalMcp(fx, fx.bearer('designer', 'mcp', ['read']).headers.Authorization);
    expect((await toolsFor(readOnly)).map(tool => tool.name)).not.toContain(assignment);
    expect(await readOnly.call(assignment, update)).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    const parameters = { entityKind: 'artboard', entityId: artboardId, limit: 10 };
    const http = result(await fx.raw(`/api/external/projects/${fx.a.projectKey}/events?${new URLSearchParams({
      entityKind: parameters.entityKind, entityId: parameters.entityId, limit: String(parameters.limit),
    })}`, web.headers), projectEventsSchema);
    const mcp = await developer.call('design_list_project_events', { ...copy, ...parameters });
    expect(mcp.data).toEqual(http);
    expect(http.items[0]).toMatchObject({ actorDisplay: 'client', channel: 'mcp', action: 'artboard_status_changed',
      from: { statusId: 'in_progress', explicit: false }, to: { statusId: status.statusId, name: creation.name } });
    expect(await developer.call('design_list_project_events', { workingCopyId: fx.b.workingCopyId }))
      .toMatchObject({ ok: false, error: { code: 'missing_reference' } });
    expect(await developer.call('design_list_trash', copy)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const removed = await fx.success('design_delete_artboard', { ...copy, artboardId, expectedRevision: version.contentRevision, operationId: 'wf-mcp-trash' }, web.headers);
    const deletedEvents = await developer.call('design_list_project_events', { ...copy, ...parameters, includeDetails: true });
    expect(deletedEvents.data).toEqual(result(await fx.raw(
      `/api/external/projects/${fx.a.projectKey}/events?entityId=${artboardId}&includeDetails=true`, web.headers), projectEventsSchema));
    expect(projectEventsSchema.parse(deletedEvents.data).items[0]).toMatchObject({ action: 'entity_deleted', displayName: 'landing desktop' });
    const trash = await fx.success('design_list_trash', { ...copy, includeDetails: true }, web.headers);
    expect(await designer.call('design_list_trash', { ...copy, includeDetails: true })).toEqual({ ok: true, data: trash });
    const entry = trash.items[0];
    if (!entry) throw new Error('Expected a deleted artboard.');
    const restore = { ...copy, trashId: entry.trashId, expectedVersion: entry.version,
      expectedRevision: removed.contentRevision, expectedVisibilityVersion: trash.visibilityVersion, operationId: 'wf-mcp-restore' };
    expect(await client.call('design_restore_entity', restore)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await designer.call('design_restore_entity', restore)).toMatchObject({ ok: true, data: { restored: [{ entityId: artboardId }] } });
  } finally { await fx.close(); }
});
