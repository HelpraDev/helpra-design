import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { main } from '../../src/service/cli.js';
import { ensureLocalDaemon } from '../../src/service/local-cli.js';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('../../src/project/design-workspace.js', () => ({
  ensureDesignWorkspace: vi.fn(),
}));
vi.mock('../../src/service/local-cli.js', () => ({
  ensureLocalDaemon: vi.fn(async () => ({ controlOrigin: 'http://127.0.0.1:4310', ipcToken: 'test-token' })),
}));
vi.mock('../../src/service/client.js', () => ({
  createServiceClient: () => ({ execute }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('design-systems clone resolves a relative destination in the CLI working directory without connection env', async () => {
  for (const key of ['DESIGN_CONTROL_ORIGIN', 'DESIGN_AGENT_TOKEN', 'DESIGN_HUMAN_TOKEN']) vi.stubEnv(key, undefined);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  execute.mockResolvedValue({ ok: true, data: {} });

  const repository = 'https://example.invalid/design-system.git';
  const destination = 'fixtures/../cloned-system';
  await main(['design-systems', 'clone', repository, destination, '--design-subdir', 'design/system']);

  expect(ensureLocalDaemon).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledWith('design_clone_design_system', {
    repository,
    destination: path.join(process.cwd(), 'cloned-system'),
    designSubdir: 'design/system',
  });
});
