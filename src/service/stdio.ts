import './application-slot-lease.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fileURLToPath } from 'node:url';
import { createServiceClient } from './client.js';
import { createLocalGuide } from '../guide/bundle.js';
import { ensureDesignWorkspace } from '../project/design-workspace.js';
import { closeOnSignals, ensureLocalDaemon } from './local-cli.js';
import { DesignError } from '../contracts/common.js';
import { createMcpServer } from './mcp.js';

export async function startStdio(options: { origin: string; token: string }) {
  const client = createServiceClient({ ...options, expectedActor: 'agent', stdio: true });
  const server = createMcpServer({ ...client, guide: createLocalGuide() });
  await server.connect(new StdioServerTransport());
  return { close: () => server.close() };
}

export async function runStdio(stateDir?: string): Promise<void> {
  const origin = process.env.DESIGN_CONTROL_ORIGIN, token = process.env.DESIGN_AGENT_TOKEN;
  if (Boolean(origin) !== Boolean(token)) {
    throw new DesignError('invalid_input', 'Set both DESIGN_CONTROL_ORIGIN and DESIGN_AGENT_TOKEN for an explicit local MCP connection.');
  }
  if (origin && token) {
    const bridge = await startStdio({ origin, token });
    closeOnSignals(bridge.close);
    return;
  }
  const daemon = await ensureLocalDaemon(await ensureDesignWorkspace(stateDir));
  const bridge = await startStdio({ origin: daemon.controlOrigin, token: daemon.ipcToken });
  closeOnSignals(bridge.close);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runStdio().catch(() => { process.stderr.write('Could not start the local stdio bridge.\n'); process.exitCode = 1; });
}
