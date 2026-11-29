import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { test, expect } from './fixture.js';
import { applySchema } from './schemas.js';
import { connectMcp, mcpOperation } from './mcp-client.js';

test('unopened dynamic/detached sample reports incomplete usage coverage through HTTP and MCP', async ({ design }) => {
  await design.client.operation('design_mutate_topology', { workingCopyId: design.workingCopyId, operationId: randomUUID(), expectedRevision: design.contentRevision, kind: 'create', entity: 'artboard', parentId: 'page-landing', value: { name: 'Incomplete provider example', entrypoint: { kind: 'html', path: 'src/coverage-samples.html' } } }, applySchema);
  const schema = z.object({ usages: z.array(z.object({ kind: z.string(), confidence: z.string() }).passthrough()), coverage: z.object({ complete: z.boolean(), unknown: z.number(), warnings: z.array(z.object({ code: z.string() }).passthrough()) }).passthrough() }).passthrough();
  const input = { workingCopyId: design.workingCopyId, componentId: 'component-button', limit: 200 };
  const http = await design.client.operation('design_find_usages', input, schema);
  expect(http.coverage.complete).toBe(false);
  expect(http.coverage.unknown).toBeGreaterThan(0);
  expect(http.usages.some((usage) => usage.kind === 'detached' && usage.confidence === 'unknown')).toBe(true);
  expect(http.coverage.warnings.some((warning) => /dynamic|detached/.test(warning.code))).toBe(true);
  const mcp = await connectMcp(design);
  try { expect((await mcpOperation(mcp, 'design_find_usages', input, schema)).data).toEqual(http); }
  finally { await mcp.close(); }
});
