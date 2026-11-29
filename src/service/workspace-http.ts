import type { ServerResponse } from 'node:http';
import { DesignError } from '../contracts/common.js';
import type { OperationActor, OperationDispatcher, OperationName } from '../contracts/operations.js';

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const projectRoutes = new Map<string, OperationName>([
  ['POST artboards', 'design_create_artboard'],
  ['POST artboards/duplicate', 'design_duplicate_artboard'],
  ['PATCH artboards/reference', 'design_set_artboard_reference'],
  ['POST topology/batch', 'design_batch_topology'],
  ['POST pages/layout', 'design_layout_page'],
  ['GET component-dirs', 'design_list_project_component_dirs'],
  ['POST component-dirs', 'design_manage_project_component_dirs'],
  ['PATCH component-dirs', 'design_manage_project_component_dirs'],
  ['POST review-attachments', 'design_upload_review_attachment'],
  ['POST archive', 'design_archive_project'],
]);
const itemRoutes = new Map<string, [OperationName, 'artboardId' | 'sourceArtboardId' | 'threadId' | 'pageId']>([
  ['PATCH artboards/reference', ['design_set_artboard_reference', 'artboardId']],
  ['POST artboards/duplicate', ['design_duplicate_artboard', 'sourceArtboardId']],
  ['POST artboards/screenshot', ['design_screenshot_artboard', 'artboardId']],
  ['POST comments/replies', ['design_reply_comment', 'threadId']],
  ['POST pages/layout', ['design_layout_page', 'pageId']],
]);

export async function workspaceRoute(
  method: string | undefined, pathname: string, actor: OperationActor, operations: OperationDispatcher,
  body: () => Promise<unknown>, send: (result: Awaited<ReturnType<OperationDispatcher['execute']>>) => void,
): Promise<boolean> {
  const [, api, collection, workingCopyId, group, item, action, extra] = pathname.split('/');
  if (api !== 'api' || !workingCopyId || !identifier.test(workingCopyId) || extra !== undefined) return false;
  let name: OperationName | undefined;
  let params: Record<string, string> = { workingCopyId };
  if (collection === 'projects' && method === 'POST' && group === 'review-attachments' && item === undefined) name = 'design_upload_review_attachment';
  if (collection === 'working-copies') {
    name = projectRoutes.get(`${method} ${[group, item, action].filter(Boolean).join('/')}`);
    const single = item && action && identifier.test(item) ? itemRoutes.get(`${method} ${group}/${action}`) : undefined;
    if (single && item) {
      const [operation, key] = single;
      name = operation;
      params = { workingCopyId, [key]: item };
    }
  }
  if (!name) return false;
  const payload = method === 'GET' ? {} : await body();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.entries(params).some(([key, value]) => key in payload && Reflect.get(payload, key) !== value)) {
    throw new DesignError('invalid_input', 'Request body must match the workspace route');
  }
  send(await operations.execute(name, { ...payload, ...params }, actor));
  return true;
}

export function sendReviewResource(response: ServerResponse, resource: { mimeType: string; bytes: Uint8Array }) {
  response.writeHead(200, { 'Content-Type': resource.mimeType, 'Content-Length': resource.bytes.length, 'Cache-Control': 'private, no-store' });
  response.end(resource.bytes);
}
