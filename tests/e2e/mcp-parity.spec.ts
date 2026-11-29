import { z } from 'zod';
import { test, expect } from './fixture.js';
import { connectMcp, mcpOperation } from './mcp-client.js';
import { captureSchema, contextSchema } from './schemas.js';
import { pngDimensions } from './artifact-checks.js';
import { createComment, commentsSchema } from './comments.js';

const usagesSchema = z.object({ usages: z.array(z.object({ id: z.string(), artboardId: z.string() }).passthrough()), contentRevision: z.string(), nextCursor: z.string().optional(), coverage: z.object({ complete: z.boolean(), known: z.number(), unknown: z.number() }).passthrough() }).passthrough();

test('real stdio MCP matches HTTP context/usages pagination and returns decodable image/resource bytes without human resolve authority', async ({ design }) => {
  const mcp = await connectMcp(design);
  try {
    const httpContext = await design.client.operation('design_get_context', { workingCopyId: design.workingCopyId }, contextSchema);
    const context = (await mcpOperation(mcp, 'design_get_context', { workingCopyId: design.workingCopyId }, contextSchema)).data;
    expect(context).toEqual(httpContext);
    expect(JSON.stringify(context)).not.toContain(design.projectRoot);
    const httpUsages = await design.client.operation('design_find_usages', { workingCopyId: design.workingCopyId, componentId: 'component-button', limit: 200 }, usagesSchema);
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await mcpOperation(mcp, 'design_find_usages', { workingCopyId: design.workingCopyId, componentId: 'component-button', limit: 1, ...(cursor ? { cursor } : {}) }, usagesSchema)).data;
      expect(page.usages.length).toBeLessThanOrEqual(1);
      ids.push(...page.usages.map((usage) => usage.id));
      cursor = page.nextCursor;
      if (ids.length > 200) throw new Error('MCP usage pagination failed to terminate');
    } while (cursor);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(httpUsages.usages.map((usage) => usage.id));
    for (const artboard of ['artboard-landing-mobile', 'artboard-app-error', 'artboard-admin-mobile']) expect(httpUsages.usages.some((usage) => usage.artboardId === artboard)).toBe(true);
    const screenshot = await mcpOperation(mcp, 'design_screenshot_artboard', { workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-mobile' }, captureSchema);
    const image = screenshot.content.find((content) => content.type === 'image');
    if (!image?.data) throw new Error('MCP screenshot omitted actual PNG bytes');
    const bytes = Buffer.from(image.data, 'base64');
    expect(pngDimensions(bytes)).toEqual({ width: 390, height: 844 });
    expect(Buffer.from(await design.client.resource(screenshot.data.resource.url)).equals(bytes)).toBe(true);
    const resources = await mcp.listResources();
    const resource = resources.resources.find((item) => item.uri.endsWith(screenshot.data.resource.id));
    if (!resource) throw new Error('MCP did not publish the screenshot resource');
    const read = z.object({ contents: z.array(z.object({ blob: z.string() }).passthrough()) }).parse(await mcp.readResource({ uri: resource.uri }));
    expect(read.contents[0]?.blob).toBe(image.data);
    const thread = await createComment(design);
    const denied = z.object({ isError: z.literal(true), content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()) }).parse(await mcp.callTool({ name: 'design_set_comment_status', arguments: { workingCopyId: design.workingCopyId, threadId: thread.id, expectedThreadVersion: thread.threadVersion, status: 'resolved' } }));
    const rejection = denied.content.find((item) => item.type === 'text')?.text;
    if (!rejection) throw new Error('MCP role denial omitted result');
    expect(JSON.parse(rejection)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    const listed = await design.client.operation('design_list_comments', { workingCopyId: design.workingCopyId }, commentsSchema);
    expect(listed.threads.find((item) => item.thread.id === thread.id)?.thread.status).toBe('open');
  } finally { await mcp.close(); }
});
