import { test as base, expect } from '@playwright/test';
import { randomUUID, createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { createDemoProject } from '../../src/project/index.js';
import type { OrcaCommand } from '../../src/service/agent/orca.js';
import { createService } from '../../src/service/index.js';
import type { WorkspaceService } from '../../src/contracts/project.js';
import { contextSchema } from './schemas.js';
import { assertLoopbackOrigin, ScenarioClient } from './http-client.js';
import { t3Fixture, type T3Fixture } from '../fixtures/t3code.js';

export interface DesignScenario {
  workspace: WorkspaceService;
  root: string;
  projectRoot: string;
  stateDir: string;
  token: string;
  agentToken: string;
  controlOrigin: string;
  previewOrigin: string;
  client: ScenarioClient;
  agent: ScenarioClient;
  projectId: string;
  workingCopyId: string;
  contentRevision: string;
  t3?: T3Fixture;
  restart(preserveOrigins?: 'preserve-origins'): Promise<void>;
  stop(): Promise<void>;
}

const healthSchema = z.object({ service: z.literal('helpra-design'), state: z.literal('ready'), controlOrigin: z.string(), previewOrigin: z.string() });

export const test = base.extend<{ design: DesignScenario; orcaCommand: OrcaCommand | undefined; t3Enabled: boolean; uiDir: string | undefined }>({
  orcaCommand: [undefined, { option: true }],
  t3Enabled: [false, { option: true }],
  uiDir: [undefined, { option: true }],
  design: async ({ orcaCommand, t3Enabled, uiDir }, use, testInfo) => {
    const root = await mkdtemp(join(tmpdir(), 'helpra-design-acceptance-'));
    const projectRoot = join(root, 'project');
    const stateDir = join(root, 'registry');
    const t3 = t3Enabled ? await t3Fixture(root) : undefined;
    const spool = join(root, 'source-exports'); await mkdir(spool, { mode: 0o700 });
    const token = randomUUID() + randomUUID();
    let running: Awaited<ReturnType<typeof createService>> | undefined;
    let scenario: DesignScenario | undefined;
    const start = async (controlPort = 0, previewPort = 0): Promise<void> => {
      running = await createService({ stateDir, token, orcaCommand, uiDir, t3Environment: t3?.env ?? { DESIGN_T3_ENABLED: '0' },
        controlPort, previewPort, sourceExport: { directory: spool, quotaBytes: 256 * 1024 * 1024, updaterReserveBytes: 4096, safetyFloorBytes: 4096, safetyInodes: 1 } });
      assertLoopbackOrigin(running.controlOrigin);
      assertLoopbackOrigin(running.previewOrigin);
      expect(running.controlOrigin).not.toBe(running.previewOrigin);
      const client = new ScenarioClient(running.controlOrigin, token);
      const health = healthSchema.parse(await (await client.request('/api/health')).json());
      expect(health.controlOrigin).toBe(running.controlOrigin);
      expect(health.previewOrigin).toBe(running.previewOrigin);
      const context = await client.operation('design_open_project', { rootPath: projectRoot }, contextSchema);
      const fields = { workspace: running.workspace, controlOrigin: running.controlOrigin, previewOrigin: running.previewOrigin, agentToken: running.agentToken, client, agent: new ScenarioClient(running.controlOrigin, running.agentToken), projectId: context.projectId, workingCopyId: context.workingCopyId, contentRevision: context.contentRevision };
      if (scenario) Object.assign(scenario, fields);
      else scenario = { root, projectRoot, stateDir, token, t3, ...fields,
        restart: async preserveOrigins => {
          const control = preserveOrigins && running ? Number(new URL(running.controlOrigin).port) : 0;
          const preview = preserveOrigins && running ? Number(new URL(running.previewOrigin).port) : 0;
          await running?.close();
          await start(control, preview);
        }, stop: async () => { await running?.close(); } };
    };
    const removeOwnedRoot = async (serviceClosed: boolean): Promise<void> => {
      try { await rm(root, { recursive: true, force: true }); }
      catch (error) {
        const relativeEntries = await readdir(root, { recursive: true }).catch(() => []);
        await testInfo.attach('cleanup-failure', { body: JSON.stringify({ serviceClosed, errorCode: error instanceof Error && 'code' in error ? error.code : 'unknown', relativeEntries: relativeEntries.slice(0, 50) }), contentType: 'application/json' });
        throw error;
      }
    };
    try {
      await createDemoProject(projectRoot);
      await start();
      if (!scenario) throw new Error('Scenario failed to initialize');
      if (process.env.DESIGN_ACCEPTANCE_FAIL_AFTER_OPEN === '1') throw new Error('Intentional harness interruption after opening owned fixture');
      await use(scenario);
    } finally {
      let serviceClosed = false;
      try { await running?.close(); serviceClosed = true; }
      finally { await removeOwnedRoot(serviceClosed); }
      const ownedDirectoryRemoved = await access(root).then(() => false, () => true);
      const controlListening = running ? await fetch(`${running.controlOrigin}/api/health`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false) : false;
      expect(ownedDirectoryRemoved).toBe(true);
      expect(controlListening).toBe(false);
      await testInfo.attach('cleanup', { body: JSON.stringify({ ownedDirectoryRemoved, serviceClosed, controlListening }), contentType: 'application/json' });
    }
  },
});

export { expect };

export async function fileChange(projectRoot: string, path: string, transform: (content: string) => string): Promise<{ path: string; expectedHash: string; content: string }> {
  const before = await readFile(join(projectRoot, path));
  const original = before.toString('utf8');
  const content = transform(original);
  expect(content, `fixture mutation must alter ${path}`).not.toBe(original);
  return { path, expectedHash: `sha256:${createHash('sha256').update(before).digest('hex')}`, content };
}
