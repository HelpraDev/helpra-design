import { designSystemSkillFieldsSchema } from '../contracts/design-system-skill.js';
import { commentClientName } from '../contracts/comment-author.js';
import { reviewImageSchema } from '../contracts/review-image.js';
import { systemBrowserResultSchema } from '../contracts/system-browser.schemas.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, type CallToolResult, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AUTHORING_BRIEF_MAX_BYTES, MAX_REFERENCE_IMAGES, PROJECT_BRIEF_MAX_BYTES } from '../contracts/project-brief.js';
import { FIND_ELEMENTS_RESPONSE_MAX_BYTES } from '../contracts/find-elements.js';
import { DesignError, type OperationResult } from '../contracts/common.js';
import type { OperationDescription } from '../contracts/operations.js';
import { captureRefSchema } from '../contracts/render.js';
import type { GuideBundle } from '../contracts/guide.types.js';
import { GUIDE_URI, GUIDE_INSTRUCTIONS } from '../guide/guide.constants.js';
import { failure } from './results.js';
import { mcpStructuredSuccess, mcpTextEnvelope } from './mcp-content.js';
import { tracksArtboardReview } from './mcp-artboard-review.js';
import { mcpInputSchema } from './mcp-input-schema.js';
import { TOPOLOGY_PAGE_BYTES, jsonByteBound } from './topology-page-budget.js';

interface McpPorts {
 guide(): Promise<GuideBundle>;
 listOperations(): Promise<OperationDescription[]>;
 execute(name: string, input: unknown, signal?: AbortSignal): Promise<OperationResult<unknown>>;
 onCancelled?(requestId: RequestId): Promise<void>;
 resource(id: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
}
const exportFilesSchema = z.object({ files: z.array(z.object({ name: z.string(), mimeType: z.string(), resource: z.object({ id: z.string() }) })) });
const workflowReads = new Set(['design_list_workflow_statuses', 'design_get_artboard_workflow', 'design_list_project_events', 'design_list_trash']);
const projectSystemReads = new Set(['design_get_system', 'design_get_design_system']);

function modelInput(name: string, input: Record<string, unknown>): Record<string, unknown> {
 if (projectSystemReads.has(name) && !input.browser && input.detail === undefined) return { ...input, detail: 'metadata' };
 if (name === 'design_query_graph' && input.limit === undefined) return { ...input, limit: 3 };
 if (name === 'design_inspect' && input.view === undefined) return { ...input, view: 'compact' };
 if (name === 'design_get_context' && input.detail === 'files' && input.read === undefined) return { ...input, read: Array.isArray(input.paths) && input.paths.length === 1 ? 'chunk' : 'refs' };
 return input;
}
function textBudget(name: string, input: Record<string, unknown>, normalized: Record<string, unknown>): number | undefined {
 if (name === 'design_get_project_brief') return input.view === 'legacy' ? PROJECT_BRIEF_MAX_BYTES : AUTHORING_BRIEF_MAX_BYTES;
 if (name === 'design_get_system_catalog' && input.view !== 'full') return 16 * 1024;
 if (name === 'design_find_elements') return FIND_ELEMENTS_RESPONSE_MAX_BYTES;
 if (projectSystemReads.has(name) && !normalized.browser && (normalized.detail === 'metadata' || normalized.detail === 'skill')) return 16 * 1024;
 if (name === 'design_get_guide' && (!input.view || input.view === 'compact' || input.view === 'index')) return 4 * 1024;
 if (name === 'design_query_graph' && input.limit === undefined) return 8 * 1024;
 if (name === 'design_inspect' && normalized.view === 'compact') return 12 * 1024;
 if (name === 'design_get_context' && normalized.read !== 'full') {
  if (normalized.detail === 'topology') return 3 * TOPOLOGY_PAGE_BYTES;
  if (normalized.detail === 'implementation' || normalized.read === 'refs') return 12 * 1024;
  if (normalized.read === 'chunk') return 16 * 1024;
 }
 return undefined;
}
export function createMcpServer(ports: McpPorts, { stateless = false, external = false } = {}) {
 const server = new Server({ name: 'helpra-design', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} },
  instructions: external ? 'Discover available operations with tools/list and available projects with design_list_projects. Each call is authorized for its target. Approval and rework require a user request.' : GUIDE_INSTRUCTIONS });
 // A stdio connection may list its issued links. HTTP requests keep no cross-client map.
 const resources = new Map<string, { name: string; mimeType: string }>();
 server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: (await ports.listOperations()).map(({ name, inputSchema }) => {
  const description = typeof inputSchema.description === 'string' ? inputSchema.description : '';
  const review = !external && tracksArtboardReview(name)
   ? ' MCP sets directly edited or newly created artboards to in_progress. Shared-only edits preserve approvals. After verification, explicitly set pending_approval with design_set_artboard_approval.'
   : '';
  return { name, description: (description + review).trim(), inputSchema: mcpInputSchema(inputSchema),
   ...((workflowReads.has(name) || projectSystemReads.has(name) || ['design_list_artboard_approvals', 'design_list_screen_transitions', 'design_list_project_component_dirs', 'design_list_assets', 'design_list_ds_docs', 'design_get_ds_doc', 'design_validate_design_system', 'design_screenshot_design_system', 'design_get_publication_status', 'design_find_elements', 'design_get_system_catalog', 'design_get_project_brief'].includes(name)) ? { annotations: { readOnlyHint: true } } : {}) };
 }) }));
 server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, requestId }): Promise<CallToolResult> => {
  const input = params.arguments ?? {};
  const namedComment = params.name === 'design_create_comment' || params.name === 'design_reply_comment' && !('editMessageId' in input);
  const client = server.getClientVersion();
  const normalized = modelInput(params.name, namedComment ? commentClientName(input, client?.title || client?.name) : input);
  let maximum = textBudget(params.name, input, normalized);
  try {
   const result = await ports.execute(params.name, normalized, signal);
   if (params.name === 'design_get_context' && normalized.detail === 'topology' &&
       jsonByteBound(result, TOPOLOGY_PAGE_BYTES + 4096) > TOPOLOGY_PAGE_BYTES + 4096) {
    throw new DesignError('resource_limit', 'Topology page exceeds its text budget');
   }
   if (maximum && projectSystemReads.has(params.name) && result.ok) {
    const skill = designSystemSkillFieldsSchema.safeParse(result.data);
    if (skill.success && (skill.data.skillMarkdown !== undefined || skill.data.skillDiagnostic)) {
     // Keep the metadata budget intact while allowing the separately bounded skill.
     maximum += Buffer.byteLength(JSON.stringify(JSON.stringify(skill.data)));
    }
   }
   const content = mcpTextEnvelope(result).content;
   if (!stateless) for (const block of content) if (block.type === 'resource_link') resources.set(block.uri, { name: block.name, mimeType: block.mimeType ?? 'application/octet-stream' });
   if (result.ok) {
    const link = (id: string, name: string, mimeType: string): void => {
     const uri = `helpra-design://resources/${id}`;
     if (!stateless) resources.set(uri, { name, mimeType });
     content.push({ type: 'resource_link', uri, name, mimeType });
    };
    if (params.name === 'design_get_project_brief') {
     const brief = z.object({ view: z.literal('authoring'), referenceScreens: z.array(z.object({
      artboardId: z.string(), resource: z.object({ id: z.string() }),
     })).max(MAX_REFERENCE_IMAGES) }).safeParse(result.data);
     if (brief.success) for (const reference of brief.data.referenceScreens) {
      const resource = await ports.resource(reference.resource.id);
      if (resource.mimeType !== 'image/png') throw new DesignError('capture_unavailable', 'Reference capture is not a PNG');
      content.push({ type: 'image', data: Buffer.from(resource.bytes).toString('base64'), mimeType: 'image/png' });
      link(reference.resource.id, `${reference.artboardId}.png`, 'image/png');
     }
    }
    const capture = captureRefSchema.safeParse(result.data);
    if (capture.success) {
     const resource = await ports.resource(capture.data.resource.id);
     content.push({ type: 'image', data: Buffer.from(resource.bytes).toString('base64'), mimeType: 'image/png' });
     link(capture.data.resource.id, `${capture.data.id}.png`, 'image/png');
     if (capture.data.visualDiff?.resource) link(capture.data.visualDiff.resource.id, `${capture.data.id}-diff.png`, 'image/png');
    }
    if (params.name === 'design_screenshot_design_system') {
     const output = z.object({ resource: z.object({ id: z.string() }) }).parse(result.data);
     const image = await ports.resource(output.resource.id);
     content.push({ type: 'image', data: Buffer.from(image.bytes).toString('base64'), mimeType: 'image/png' });
     link(output.resource.id, 'design-system.png', 'image/png');
    }
    const systemFile = systemBrowserResultSchema.safeParse(result.data);
    if (systemFile.success && systemFile.data.browser.kind === 'file') link(systemFile.data.browser.resource.id, systemFile.data.browser.file.path.split('/').at(-1) ?? 'system-source', systemFile.data.browser.file.mimeType);
    const review = z.object({ attachments: z.array(reviewImageSchema) }).safeParse(result.data);
    if (review.success) for (const image of review.data.attachments) {
    const id = /^helpra-design:\/\/resources\/(review_image_[a-f0-9]{64}_[a-f0-9]{64}|external-[A-Za-z0-9_-]{43})$/.exec(image.resourceUri)?.[1];
     if (id) link(id, image.fileName, image.mimeType);
    }
    const files = exportFilesSchema.safeParse(result.data);
    if (files.success) for (const file of files.data.files) link(file.resource.id, file.name, file.mimeType);
   }
   const response = { content, isError: !result.ok };
   if (maximum && Buffer.byteLength(JSON.stringify(response), 'utf8') > maximum) throw new DesignError('resource_limit', 'Compact MCP response exceeds its text budget; narrow the selection or request an explicit full read');
   const structuredContent = mcpStructuredSuccess(result, response, maximum);
   return structuredContent ? { ...response, structuredContent } : response;
  } catch (error) {
   const response = mcpTextEnvelope(failure(error));
   if (maximum && Buffer.byteLength(JSON.stringify(response)) > maximum) {
    return mcpTextEnvelope(failure(new DesignError('resource_limit', 'Compact MCP response exceeds its byte limit.')));
   }
   return response;
  } finally {
   if (signal.aborted) await ports.onCancelled?.(requestId);
  }
 });
 server.setRequestHandler(ListResourcesRequestSchema, async () => { const guide = await ports.guide(); return { resources: [{ uri: GUIDE_URI, name: 'helpra-design', mimeType: 'text/markdown', _meta: { guide: guide.identity } }, ...[...resources].map(([uri, metadata]) => ({ uri, ...metadata }))] }; });
 server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  if (params.uri === GUIDE_URI) { const guide = await ports.guide(); return { contents: [{ uri: GUIDE_URI, mimeType: 'text/markdown', text: guide.text, _meta: { guide: guide.identity } }] }; }
  const match = /^helpra-design:\/\/resources\/([A-Za-z0-9_.:-]{1,200})$/.exec(params.uri);
  if (!match?.[1]) throw new DesignError('invalid_input', 'Unknown resource URI.');
  const resource = await ports.resource(match[1]);
  return { contents: [{ uri: params.uri, mimeType: resource.mimeType, blob: Buffer.from(resource.bytes).toString('base64') }] };
 });
 return server;
}
