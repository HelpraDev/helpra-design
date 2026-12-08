import './application-slot-lease.js';
import { DesignError } from '../contracts/common.js';
import { ensureDesignWorkspace, designWorkspace } from '../project/design-workspace.js';
import { closeOnSignals, launchLocalDaemon } from './local-cli.js';
import { announceApplicationReady, readUpdateMode } from './application-update.js';
import { startInstalledApplication } from './installed-application.js';

async function main(): Promise<void> {
  const [, , root, runtime, controlPort, previewPort, rawUpdateMode] = process.argv;
  if (!root || !runtime) throw new DesignError('invalid_input', 'Daemon workspace is required.');
  const updateMode = readUpdateMode(rawUpdateMode);
  const layout = await ensureDesignWorkspace(runtime === root ? root : undefined,
    runtime === root ? {} : { HELPRA_DESIGN_HOME: root });
  if (designWorkspace(undefined, { HELPRA_DESIGN_HOME: root }).root !== layout.root)
    throw new DesignError('invalid_input', 'Daemon workspace changed during startup.');
  if (!process.env.DESIGN_EMBED_PARENT_ORIGIN && await startInstalledApplication(layout.state, updateMode, {
    entry: 'daemon', args: process.argv.slice(2),
  })) return;
  const result = await launchLocalDaemon(layout, controlPort === undefined ? undefined : Number(controlPort),
    previewPort === undefined ? undefined : Number(previewPort), updateMode);
  if (result.owned) {
    closeOnSignals(result.owned.close);
    announceApplicationReady();
  }
}

await main().catch(() => { process.exitCode = 1; });
