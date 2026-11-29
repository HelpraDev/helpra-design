import { DesignError } from '../contracts/common.js';
import { ensureDesignWorkspace } from '../project/design-workspace.js';
import { createService } from './index.js';
import { closeOnSignals } from './local-cli.js';
import { validateRemote } from './remote-config.js';

export async function runRemote(options: {
  directory?: string; controlOrigin?: string; previewOrigin?: string; allowPrivateHttp?: boolean;
  controlPort?: number; previewPort?: number; statelessMcp?: boolean;
}, env = process.env): Promise<void> {
  const controlOrigin = options.controlOrigin ?? env.DESIGN_CONTROL_ORIGIN;
  const previewOrigin = options.previewOrigin ?? env.DESIGN_PREVIEW_ORIGIN;
  const token = env.DESIGN_HUMAN_TOKEN;
  const agentToken = env.DESIGN_AGENT_TOKEN;
  if (!controlOrigin || !previewOrigin || !token || !agentToken) {
    throw new DesignError('invalid_input', 'Remote mode requires DESIGN_CONTROL_ORIGIN, DESIGN_PREVIEW_ORIGIN, DESIGN_HUMAN_TOKEN and DESIGN_AGENT_TOKEN');
  }
  const hookUrl = env.DESIGN_AGENT_WEBHOOK_URL, hookSecret = env.DESIGN_AGENT_WEBHOOK_SECRET;
  if (Boolean(hookUrl) !== Boolean(hookSecret)) throw new DesignError('invalid_input', 'Configure both the webhook URL and signing key');
  const remote = {
    controlOrigin, previewOrigin, allowPrivateHttp: options.allowPrivateHttp,
    bindHost: env.DESIGN_BIND_HOST ?? '127.0.0.1',
    ...(hookUrl && hookSecret ? { webhook: { url: hookUrl, secret: hookSecret } } : {}),
  };
  validateRemote(remote);
  const layout = await ensureDesignWorkspace(options.directory, env);
  const service = await createService({
    stateDir: layout.state, registryDir: layout.root, uiSessionsDir: layout.uiSessions,
    remote, token, agentToken, statelessMcp: options.statelessMcp, controlPort: options.controlPort ?? 4310, previewPort: options.previewPort ?? 4311,
  });
  closeOnSignals(service.close);
  process.stdout.write(JSON.stringify({ event: 'ready', mode: 'remote', controlOrigin, previewOrigin }) + '\n');
}
