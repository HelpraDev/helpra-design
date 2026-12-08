import { idSchema } from '../../../contracts/common.schemas.js';
import { deviceLabelSchema } from '../../../contracts/external-credentials.js';
import { t3ThreadIdSchema } from '../../../contracts/agent-providers.js';
import { DesignError } from '../../../contracts/design-error.js';
import { ensureDesignWorkspace } from '../../../project/design-workspace.js';
import { runLocalBridge } from '../../agent/local-bridge.js';
import { ensureLocalDaemon } from '../../local-cli.js';
import { personalOrigin } from '../client/cli.js';
import { readPatEnv } from '../client/login.js';
import { externalAccess } from '../client/refresh.js';
import { BridgeClientHttp, BridgeHttpError } from './client-http.js';
import { runPersonalBridge } from './client.js';
import { accountDirectory, bridgeDirectory } from './installation.js';
import { bindLocalT3 } from './local-binding.js';
import { bridgeCatalogSchema } from './protocol.js';

type Flags = Map<string, string | true>;
const usage = () => new DesignError('invalid_input', 'Use helpra-design bridge or helpra-design bridge --origin <HTTPS_URL>. For local T3 binding, see bridge bind in --help.');

function flag(flags: Flags, key: string) {
  const value = flags.get(key);
  if (value === true || value === '') throw usage();
  return value;
}

export async function runBridgeCommand(positional: string[], flags: Flags) {
  const binding = positional[0] === 'bind';
  if (positional.length !== Number(binding)) throw usage();
  const value = flag(flags, 'origin');
  const known = !value ? ['state-dir'] : binding ? ['origin', 'pat-env', 'working-copy', 'root', 'thread'] : ['origin', 'pat-env', 'device-name'];
  if ([...flags.keys()].some(key => !known.includes(key)) || binding && !value) throw usage();
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    if (!value) {
      const layout = await ensureDesignWorkspace(flag(flags, 'state-dir'));
      const daemon = await ensureLocalDaemon(layout);
      return await runLocalBridge(layout.runtime, daemon.controlOrigin, signal);
    }
    const origin = personalOrigin(value);
    const variable = flag(flags, 'pat-env');
    const pat = variable ? readPatEnv(variable) : undefined;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      key !== variable && !(variable && process.platform === 'win32' && key.toUpperCase() === variable.toUpperCase())));
    const access = () => pat ? Promise.resolve(pat) : externalAccess(origin, 'bridge');
    const directory = await bridgeDirectory(origin);
    if (binding) {
      const copy = idSchema.safeParse(flag(flags, 'working-copy'));
      const root = flag(flags, 'root');
      const rawThread = flag(flags, 'thread');
      const thread = t3ThreadIdSchema.safeParse(rawThread);
      if (!copy.success || !root || rawThread && !thread.success) throw usage();
      const catalog = await new BridgeClientHttp(origin, await access()).call('projects', bridgeCatalogSchema, signal);
      const project = catalog.projects.find(item => item.workingCopyId === copy.data);
      if (!project) throw new DesignError('missing_reference', 'This account cannot deliver comments from the selected working copy.');
      await bindLocalT3({ origin, directory: await accountDirectory(directory, catalog), project, root, threadId: thread.data, env });
      process.stdout.write(`T3 Code working copy bound for ${copy.data}.\n`);
      return;
    }
    const name = flag(flags, 'device-name');
    const device = deviceLabelSchema.safeParse(name);
    if (name && !device.success) throw usage();
    await runPersonalBridge({ origin, directory, access, deviceLabel: device.data, env, signal });
  } catch (error) {
    if (error instanceof BridgeHttpError) throw new DesignError('unauthorized', 'The selected server rejected the bridge credential. Run helpra-design login <URL> or provide a PAT with read and review access.');
    throw error;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
