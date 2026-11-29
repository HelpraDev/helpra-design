import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { createDemoProject, createWorkspaceService } from '../../src/project/index.js';
import { createRendererService } from '../../src/render/index.js';
import { createDesignService } from '../../src/system/index.js';
import { createReviewService } from '../../src/review/index.js';
import { createOperations } from '../../src/service/operations.js';
import { createMcpServer } from '../../src/service/mcp.js';

export const textResultSchema = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional(), uri: z.string().optional(), blob: z.string().optional(), data: z.string().optional() }).passthrough()), isError: z.boolean().optional() }).passthrough();
export const remoteAgent = { kind: 'agent', trustedLocal: false } as const;
export async function ergonomicsFixture() {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-mcp-reads-')), root = path.join(directory, 'project');
 await createDemoProject(root);
 const unicode = '\uFEFF' + 'Привет 😀 \\"\n\t\u0000\u0001'.repeat(2000);
 const binary = Buffer.from(Array.from({ length: 18000 }, (_, index) => index % 256));
 await writeFile(path.join(root, 'src/escaped.txt'), unicode);
 await writeFile(path.join(root, 'assets/binary.bin'), binary);
 await writeFile(path.join(root, 'src/unrelated-large.html'), '<h1>Unrelated</h1>'.repeat(20000));
 const workspace = await createWorkspaceService({ stateDir: path.join(directory, 'state'), watch: false });
 const project = await workspace.openProject({ rootPath: root });
 await workspace.ensureSnapshot(project.workingCopyId, project.contentRevision);
 const renderer = createRendererService({ workspace, stateDir: path.join(directory, 'resources') });
 const design = createDesignService(workspace), review = createReviewService(workspace, { evidence: {
  getRender: id => renderer.getRender(id), inspectDom: input => renderer.inspectDom(input), getCapture: id => renderer.getCapture(id),
  getValidation: (id, report) => design.getValidation(id, report), readResource: id => renderer.readResource(id), currentRender: input => renderer.render(input),
 } });
 const operations = createOperations({ workspace, design, renderer, review, mode: 'server' });
 const server = createMcpServer({ listOperations: async () => operations.listOperations(remoteAgent), execute: (name, input) => operations.execute(name, input, remoteAgent), guide: () => design.getGuide(), resource: id => renderer.readResource(id) });
 const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
 const client = new Client({ name: 'in-memory-read-test', version: '1' });
 await server.connect(serverTransport); await client.connect(clientTransport);
 const call = async (name: string, input: Record<string, unknown>) => textResultSchema.parse(await client.callTool({ name, arguments: input }));
 return { directory, root, workspace, project, renderer, design, operations, client, call, unicode, binary,
  async close() { await client.close(); await server.close(); await renderer.close(); await workspace.close(); await rm(directory, { recursive: true, force: true }); },
 };
}
