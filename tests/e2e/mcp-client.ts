import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import type { DesignScenario } from './fixture.js';
import { z } from 'zod';

export async function connectMcp(design: DesignScenario): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/service/stdio.ts'],
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env: {
      PATH: process.env.PATH ?? '',
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? '',
      DESIGN_CONTROL_ORIGIN: design.controlOrigin,
      DESIGN_AGENT_TOKEN: design.agentToken,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'design-acceptance', version: '1.0.0' });
  try {
    await client.connect(transport);
    return client;
  } catch {
    await transport.close();
    throw new Error('MCP bridge failed to connect to the owned local service');
  }
}

export async function mcpOperation<T>(client: Client, name: string, input: Record<string, unknown>, schema: z.ZodType<T>): Promise<{ data: T; content: Array<{ type: string; data?: string; mimeType?: string }> }> {
  const result = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional(), data: z.string().optional(), mimeType: z.string().optional() }).passthrough()), isError: z.boolean().optional() }).parse(await client.callTool({ name, arguments: input }));
  const text = result.content.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error(`${name}: MCP response omitted the JSON result`);
  const envelope = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), data: schema }), z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) })]).parse(JSON.parse(text));
  if (!envelope.ok) throw new Error(`${name}: MCP operation failed, code=${envelope.error.code}`);
  return { data: envelope.data, content: result.content };
}
