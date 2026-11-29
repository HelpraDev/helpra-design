import { DesignError } from '../contracts/common.js';
import { ensureDesignWorkspace, designWorkspace } from '../project/design-workspace.js';
import { closeOnSignals, launchLocalDaemon } from './local-cli.js';

async function main(): Promise<void> {
  const [, , root, runtime] = process.argv;
  if (!root || !runtime) throw new DesignError('invalid_input', 'Daemon workspace is required.');
  const layout = await ensureDesignWorkspace(runtime === root ? root : undefined,
    runtime === root ? {} : { HELPRA_DESIGN_HOME: root });
  if (designWorkspace(undefined, { HELPRA_DESIGN_HOME: root }).root !== layout.root)
    throw new DesignError('invalid_input', 'Daemon workspace changed during startup.');
  const result = await launchLocalDaemon(layout);
  if (result.owned) closeOnSignals(result.owned.close);
}

await main().catch(() => { process.exitCode = 1; });
