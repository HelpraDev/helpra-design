import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { designWorkspace, ensureDesignWorkspace } from '../../src/project/design-workspace.js';
import { main } from '../../src/service/cli.js';
import { runExternal } from '../../src/service/external/entry.js';
import { startInstalledApplication } from '../../src/service/installed-application.js';
import { ensureLocalDaemon, launchLocalDaemon } from '../../src/service/local-cli.js';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock('../../src/project/design-workspace.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/project/design-workspace.js')>(),
  ensureDesignWorkspace: vi.fn(),
}));
vi.mock('../../src/service/local-cli.js', () => ({
  closeOnSignals: vi.fn(),
  ensureLocalDaemon: vi.fn(async () => ({ controlOrigin: 'http://127.0.0.1:4310', ipcToken: 'test-token' })),
  launchLocalDaemon: vi.fn(async () => ({ descriptor: { controlOrigin: 'http://127.0.0.1:14000', previewOrigin: 'http://127.0.0.1:14001' } })),
  openLocalUi: vi.fn(),
}));
vi.mock('../../src/service/installed-application.js', () => ({ startInstalledApplication: vi.fn(async () => false) }));
vi.mock('../../src/service/external/entry.js', () => ({
  runExternal: vi.fn(),
}));
vi.mock('../../src/service/client.js', () => ({
  createServiceClient: () => ({ execute }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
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

const updateFlags = [
  { flags: ['--update-mode=kubernetes'], env: 'self_update', expected: 'kubernetes' },
  { flags: ['--update-mode', 'kubernetes'], env: 'self_update', expected: 'kubernetes' },
  { flags: ['--update-mode=self_update'], env: 'kubernetes', expected: 'self_update' },
] as const;

test.each(updateFlags)('local start uses $expected from $flags ahead of $env', async ({ flags, env, expected }) => {
  vi.stubEnv('HELPRA_DESIGN_UPDATE_MODE', env);
  vi.stubEnv('DESIGN_EMBED_PARENT_ORIGIN', undefined);
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const layout = designWorkspace(path.resolve('isolated-workspace'));
  vi.mocked(ensureDesignWorkspace).mockResolvedValue(layout);
  const args = ['start', ...flags, '--port', '0', '--preview-port', '0'];

  await main(args);

  expect(startInstalledApplication).toHaveBeenCalledWith(layout.state, expected, { entry: 'cli', args });
  expect(launchLocalDaemon).toHaveBeenCalledWith(layout, 0, 0, expected);
});

test.each(updateFlags)('external start uses $expected from $flags ahead of $env', async ({ flags, env, expected }) => {
  vi.stubEnv('HELPRA_DESIGN_UPDATE_MODE', env);
  const args = ['start', '--external', ...flags];

  await main(args);

  expect(runExternal).toHaveBeenCalledWith(expect.objectContaining({ mode: 'external', updateMode: expected }), args);
});

test.each([{ options: [] }, { options: ['--external'] }])('rejects an unknown update mode on start $options', async ({ options }) => {
  await expect(main(['start', ...options, '--update-mode=other'])).rejects.toMatchObject({
    code: 'invalid_input', message: '--update-mode must be self_update or kubernetes.',
  });
  expect(launchLocalDaemon).not.toHaveBeenCalled();
  expect(runExternal).not.toHaveBeenCalled();
});
