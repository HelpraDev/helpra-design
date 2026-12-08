import type { IncomingMessage } from 'node:http';
import type { OperationName } from '../../contracts/operations.js';
import { DesignError } from '../../contracts/design-error.js';
import { readAuthJson } from './request.js';

const key = '([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})';
const copy = '/api/working-copies/' + key;
type Route = readonly [method: string, template: RegExp, operation: OperationName, fields: readonly string[]];
const route = (method: string, pattern: string, name: OperationName, ...fields: string[]): Route =>
  [method, new RegExp('^' + pattern + '$'), name, fields];
const routes = [
  route('GET', '/api/design-systems', 'design_list_design_systems'),
  route('GET', '/api/recents', 'design_list_recents'),
  route('POST', '/api/recents', 'design_touch_recent'),
  route('PATCH', copy, 'design_update_project', 'workingCopyId'),
  route('POST', copy + '/archive', 'design_archive_project', 'workingCopyId'),
  route('POST', copy + '/artboards', 'design_create_artboard', 'workingCopyId'),
  route('POST', copy + '/artboards/duplicate', 'design_duplicate_artboard', 'workingCopyId'),
  route('POST', copy + '/artboards/' + key + '/duplicate', 'design_duplicate_artboard', 'workingCopyId', 'sourceArtboardId'),
  route('PATCH', copy + '/artboards/reference', 'design_set_artboard_reference', 'workingCopyId'),
  route('PATCH', copy + '/artboards/' + key + '/reference', 'design_set_artboard_reference', 'workingCopyId', 'artboardId'),
  route('PATCH', copy + '/artboards/' + key + '/appearance', 'design_set_artboard_appearance', 'workingCopyId', 'artboardId'),
  route('POST', copy + '/artboards/' + key + '/screenshot', 'design_screenshot_artboard', 'workingCopyId', 'artboardId'),
  route('POST', copy + '/topology/batch', 'design_batch_topology', 'workingCopyId'),
  route('POST', copy + '/pages/layout', 'design_layout_page', 'workingCopyId'),
  route('POST', copy + '/pages/' + key + '/layout', 'design_layout_page', 'workingCopyId', 'pageId'),
  route('GET', copy + '/component-dirs', 'design_list_project_component_dirs', 'workingCopyId'),
  route('POST', copy + '/component-dirs', 'design_manage_project_component_dirs', 'workingCopyId'),
  route('PATCH', copy + '/component-dirs', 'design_manage_project_component_dirs', 'workingCopyId'),
  route('POST', copy + '/review-attachments', 'design_upload_review_attachment', 'workingCopyId'),
  route('POST', '/api/projects/' + key + '/review-attachments', 'design_upload_review_attachment', 'workingCopyId'),
  route('POST', copy + '/comments', 'design_create_comment', 'workingCopyId'),
  route('POST', copy + '/comments/' + key + '/replies', 'design_reply_comment', 'workingCopyId', 'threadId'),
  route('PATCH', copy + '/comments/' + key + '/messages/' + key, 'design_reply_comment', 'workingCopyId', 'threadId', 'editMessageId'),
  route('DELETE', copy + '/comments/' + key, 'design_delete_comment', 'workingCopyId', 'threadId'),
  route('GET', copy + '/approvals', 'design_list_artboard_approvals', 'workingCopyId'),
  route('GET', copy + '/events', 'design_list_project_events', 'workingCopyId'),
  route('GET', copy + '/trash', 'design_list_trash', 'workingCopyId'),
  route('POST', copy + '/trash/' + key + '/restore', 'design_restore_entity', 'workingCopyId', 'trashId'),
  route('POST', copy + '/approvals', 'design_set_artboard_approval', 'workingCopyId'),
  route('POST', copy + '/artboards/' + key + '/approval', 'design_set_artboard_approval', 'workingCopyId', 'artboardId'),
  route('GET', copy + '/transitions', 'design_list_screen_transitions', 'workingCopyId'),
  route('POST', copy + '/transitions', 'design_set_screen_transitions', 'workingCopyId'),
  route('POST', copy + '/artboards/' + key + '/transitions', 'design_set_screen_transitions', 'workingCopyId', 'artboardId'),
  route('DELETE', copy + '/artboards/' + key + '/transitions/' + key, 'design_set_screen_transitions', 'workingCopyId', 'artboardId', 'transitionId'),
] satisfies Route[];

export function readOperationJson(request: IncomingMessage) {
  return readAuthJson(request, 14 * 1024 * 1024);
}
const invalid = () => new DesignError('invalid_input', 'Operation parameters must match the requested route.');

export async function resolveOperationRoute(request: IncomingMessage, url: URL) {
  if (request.method === 'POST' && url.pathname.startsWith('/api/operations/')) {
    if (url.search) throw invalid();
    const name = url.pathname.slice('/api/operations/'.length);
    return { name, input: await readOperationJson(request) };
  }
  for (const [method, template, name, fields] of routes) {
    if (request.method !== method) continue;
    const match = template.exec(url.pathname);
    if (!match) continue;
    const identity = Object.fromEntries(fields.map((field, index) => [field, match[index + 1]]));
    if (method === 'GET') {
      return { name, input: operationQuery(name, url.searchParams, identity) };
    }
    if (url.search) throw invalid();
    if (method === 'DELETE' && name === 'design_set_screen_transitions') return { name, input: { ...identity, targetArtboardId: null } };
    const payload = await readOperationJson(request);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      Object.entries(identity).some(([field, value]) => field in payload && Reflect.get(payload, field) !== value)) throw invalid();
    return { name, input: { ...payload, ...identity } };
  }
}

export function operationQuery(name: OperationName, query: URLSearchParams, identity: Record<string, string | undefined>) {
  const params = new Map<string, string | number | boolean | string[]>();
  for (const [rawKey, value] of query) {
    const key = name === 'design_list_project_events' && rawKey === 'after' ? 'cursor' : rawKey;
    if (params.has(key) || Object.hasOwn(identity, key)) throw invalid();
    if (key === 'limit' && ['design_list_project_events', 'design_list_trash', 'design_list_recents'].includes(name)) params.set(key, Number(value));
    else if (name === 'design_list_project_events' && key === 'actions') params.set(key, value.split(','));
    else if (key === 'includeDetails' && ['design_list_project_events', 'design_list_trash'].includes(name) &&
      ['true', 'false'].includes(value)) params.set(key, value === 'true');
    else params.set(key, value);
  }
  return { ...Object.fromEntries(params), ...identity };
}
