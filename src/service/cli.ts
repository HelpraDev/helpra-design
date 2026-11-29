import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDesignWorkspace } from '../project/design-workspace.js';
import { closeOnSignals, ensureLocalDaemon, launchLocalDaemon, openLocalUi } from './local-cli.js';
import { runStdio } from './stdio.js';
import { createServiceClient } from './client.js';
import { createDemoProject } from '../project/index.js';
import { DesignError } from '../contracts/common.js';
import { cliOperationActor } from './operation-policy.js';
import { failure } from './results.js';

const HELP = `Helpra Design local editor

  helpra-design [start] [--state-dir DIR] [--port 4310] [--preview-port 4311]
  helpra-design --mode remote [--control-origin URL] [--preview-origin URL]
  helpra-design orca-bridge [--origin URL]
  helpra-design mcp
  helpra-design demo [--state-dir DIR] [--project DIR] [--port 4310]
  helpra-design open ROOT [--create] [--name NAME] [--design-system ID]
  helpra-design clone REPOSITORY DESTINATION [--branch NAME] [--design-subdir DIR]
  helpra-design design-systems list|register|clone|update|remove ...
  helpra-design context WORKING_COPY [--detail summary|system|topology|files]
  helpra-design approvals WORKING_COPY [--status s1,s2] [--canvas ID] [--page ID] [--search TEXT]
  helpra-design set-approval WORKING_COPY ARTBOARD_ID... --status pending_approval|in_progress|needs_rework|approved|none [--note TEXT] [--expected-revision REV]
  helpra-design apply|validate|capture|export --input FILE
  helpra-design call OPERATION --input FILE [--server]

Use npx @helpra/design in place of helpra-design to run from npm.
Start opens the local editor and prints its origins. Loopback opens without login.
Use HELPRA_DESIGN_HOME to choose a workspace or --state-dir for a legacy registry.
Local commands discover or start the daemon for the same workspace.
Set DESIGN_CONTROL_ORIGIN and the appropriate token to select a service explicitly.
The mcp command discovers or starts the same local service without configuration.
Use --server with an exact HTTPS DESIGN_CONTROL_ORIGIN for an explicitly configured
server connection; DESIGN_AGENT_TOKEN must be the separate publisher credential
for design_publish_changes. The local stdio bridge remains loopback-only.
`;

function parse(args: string[]) {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) continue;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const next = args[i + 1];
    if (next && !next.startsWith('--')) { flags.set(arg.slice(2), next); i++; }
    else flags.set(arg.slice(2), true);
  }
  return { flags, positional };
}
function value(flags: Map<string, string | true>, name: string): string | undefined {
  const result = flags.get(name);
  if (result === true) throw new DesignError('invalid_input', `--${name} requires a value.`);
  return result;
}
function localPath(input: string | undefined): string | undefined {
  return input ? path.resolve(input) : undefined;
}
function port(input: string | undefined): number | undefined {
  if (input === undefined) return undefined;
  const number = Number(input);
  if (!Number.isInteger(number) || number < 0 || number > 65535) throw new DesignError('invalid_input', 'Port must be an integer from 0 to 65535.');
  return number;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') { process.stdout.write(HELP); return; }
  const { flags, positional } = parse(args);
  const command = positional.shift() ?? 'start';
  const legacyDirectory = value(flags, 'state-dir');
  const mode = value(flags, 'mode');
  const allowPrivateHttp = flags.has('allow-private-http-origins');
  if (mode === 'remote' && command === 'start') {
    const { runRemote } = await import('./remote.js');
    return runRemote({
      directory: legacyDirectory, controlOrigin: value(flags, 'control-origin'), previewOrigin: value(flags, 'preview-origin'),
      controlPort: port(value(flags, 'port')), previewPort: port(value(flags, 'preview-port')),
      allowPrivateHttp, statelessMcp: flags.has('stateless-mcp'),
    });
  }
  if (mode === 'publication' && command === 'start') { await import('./server.js'); return; }
  if (mode && mode !== 'local') throw new DesignError('invalid_input', 'Unknown service mode or incompatible command');
  if (command === 'orca-bridge') {
    const { runOrcaBridge } = await import('./agent/orca-bridge.js');
    const origin = value(flags, 'origin') ?? process.env.DESIGN_CONTROL_ORIGIN;
    if (!origin) throw new DesignError('invalid_input', 'Set DESIGN_CONTROL_ORIGIN or pass --origin');
    const token = process.env.DESIGN_AGENT_TOKEN;
    if (!token) throw new DesignError('unauthorized', 'Set DESIGN_AGENT_TOKEN for the bridge');
    const layout = await ensureDesignWorkspace(legacyDirectory);
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    process.once('SIGTERM', () => controller.abort());
    return runOrcaBridge({ directory: layout.state, origin, token, signal: controller.signal, allowPrivateHttp });
  }
  if (command === 'mcp') return runStdio(legacyDirectory);
  if (command === 'start' || command === 'demo') {
    const layout = await ensureDesignWorkspace(legacyDirectory);
    let demoRoot: string | undefined;
    if (command === 'demo') {
      demoRoot = path.resolve(value(flags, 'project') ?? path.join(layout.projects, 'demo-project'));
      await mkdir(path.dirname(demoRoot), { recursive: true });
      try { await readFile(path.join(demoRoot, 'design.manifest.json')); }
      catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') await createDemoProject(demoRoot); else throw error; }
    }
    const { descriptor, owned } = await launchLocalDaemon(layout, port(value(flags, 'port')), port(value(flags, 'preview-port')));
    if (owned) closeOnSignals(owned.close);
    try {
      if (demoRoot) {
        const result = await createServiceClient({ origin: descriptor.controlOrigin, expectedActor: 'human' })
          .execute('design_open_project', { rootPath: demoRoot });
        if (!result.ok) throw new DesignError(result.error.code, result.error.message);
      }
    } catch (error) { await owned?.close(); throw error; }
    const { controlOrigin, previewOrigin } = descriptor;
    const legacyCredentials = legacyDirectory && owned ? { token: owned.token, agentToken: owned.agentToken } : {};
    process.stdout.write(`${JSON.stringify({ event: 'ready', service: 'helpra-design', controlOrigin, previewOrigin, ...legacyCredentials })}\n`);
    if (args.length === 0) openLocalUi(controlOrigin);
    return;
  }
  let operation: string, input: unknown;
  if (command === 'open') { operation = 'design_open_project'; input = { rootPath: localPath(positional[0]), ...(flags.has('create') ? { create: true, name: value(flags, 'name') } : {}), ...(value(flags, 'design-system') ? { designSystemId: value(flags, 'design-system') } : {}) }; }
  else if (command === 'clone') { operation = 'design_clone_project'; input = { repository: positional[0], destination: localPath(positional[1]), ...(value(flags, 'branch') ? { branch: value(flags, 'branch') } : {}), ...(value(flags, 'design-subdir') ? { designSubdir: value(flags, 'design-subdir') } : {}) }; }
  else if (command === 'design-systems') {
    const sub = positional[0] ?? 'list';
    if (sub === 'list') { operation = 'design_list_design_systems'; input = {}; }
    else if (sub === 'register') { operation = 'design_register_design_system'; input = { rootPath: localPath(positional[1]), ...(value(flags, 'id') ? { systemId: value(flags, 'id') } : {}), ...(value(flags, 'name') ? { name: value(flags, 'name') } : {}), ...(value(flags, 'remote') ? { remote: value(flags, 'remote') } : {}) }; }
    else if (sub === 'clone') { operation = 'design_clone_design_system'; input = { repository: positional[1], destination: localPath(positional[2]), ...(value(flags, 'branch') ? { branch: value(flags, 'branch') } : {}), ...(value(flags, 'design-subdir') ? { designSubdir: value(flags, 'design-subdir') } : {}), ...(value(flags, 'id') ? { systemId: value(flags, 'id') } : {}), ...(value(flags, 'name') ? { name: value(flags, 'name') } : {}) }; }
    else if (sub === 'update') { operation = 'design_update_design_system'; input = { systemId: positional[1], ...(value(flags, 'root') ? { rootPath: localPath(value(flags, 'root')) } : {}), ...(value(flags, 'name') ? { name: value(flags, 'name') } : {}), ...(value(flags, 'remote') ? { remote: value(flags, 'remote') } : {}) }; }
    else if (sub === 'remove') { operation = 'design_remove_design_system'; input = { systemId: positional[1] }; }
    else throw new DesignError('invalid_input', 'Unknown design-systems command. Use list|register|clone|update|remove.');
  }
  else if (command === 'context') { operation = 'design_get_context'; input = { workingCopyId: positional[0], ...(value(flags, 'detail') ? { detail: value(flags, 'detail') } : {}) }; }
  else if (command === 'approvals') {
    operation = 'design_list_artboard_approvals';
    const rawStatus = value(flags, 'status');
    const parsedStatuses = rawStatus ? rawStatus.split(',').map((item) => item.trim()).filter(Boolean) : [];
    input = {
      workingCopyId: positional[0],
      ...(parsedStatuses.length === 1 ? { status: parsedStatuses[0] } : parsedStatuses.length > 1 ? { status: parsedStatuses } : {}),
      ...(value(flags, 'canvas') ? { canvasId: value(flags, 'canvas') } : {}),
      ...(value(flags, 'page') ? { pageId: value(flags, 'page') } : {}),
      ...(value(flags, 'search') ? { search: value(flags, 'search') } : {}),
    };
  }
  else if (command === 'set-approval') {
    operation = 'design_set_artboard_approval';
    const rawStatus = value(flags, 'status');
    const status = rawStatus === 'none' || rawStatus === 'null' ? null : rawStatus;
    const artboardIds = positional.slice(1);
    const noteValue = value(flags, 'note') ?? value(flags, 'comment');
    input = {
      workingCopyId: positional[0],
      ...(artboardIds.length > 1 ? { artboardIds } : { artboardId: artboardIds[0] }),
      status,
      ...(noteValue !== undefined ? { note: noteValue } : {}),
      ...(value(flags, 'updated-by') ? { updatedBy: value(flags, 'updated-by') } : {}),
      ...(value(flags, 'expected-revision') ? { expectedRevision: value(flags, 'expected-revision') } : {}),
    };
  }
  else {
    const commands: Record<string, string> = { apply: 'design_apply_changes', validate: 'design_validate', capture: 'design_screenshot_artboard', export: 'design_export' };
    const selected = command === 'call' ? positional[0] : commands[command];
    if (!selected) throw new DesignError('invalid_input', 'Unknown command. Use --help.');
    operation = selected;
    const filename = value(flags, 'input');
    if (!filename) throw new DesignError('invalid_input', 'This command requires --input FILE.');
    try { input = JSON.parse(await readFile(filename, 'utf8')) as unknown; }
    catch { throw new DesignError('invalid_input', 'The input file must contain valid JSON.'); }
  }
  const expectedActor = cliOperationActor(operation);
  const remote = flags.has('server');
  const origin = process.env.DESIGN_CONTROL_ORIGIN;
  const key = expectedActor === 'human' ? 'DESIGN_HUMAN_TOKEN' : 'DESIGN_AGENT_TOKEN';
  const token = process.env[key];
  let client: ReturnType<typeof createServiceClient>;
  if (remote || origin || token) {
    if (!origin || !token && (remote || expectedActor !== 'human')) {
      throw new DesignError('service_unavailable', `Set DESIGN_CONTROL_ORIGIN and ${key} for the selected service.`);
    }
    client = createServiceClient({ origin, token, expectedActor, remote });
  } else {
    const daemon = await ensureLocalDaemon(await ensureDesignWorkspace(legacyDirectory));
    client = createServiceClient({
      origin: daemon.controlOrigin,
      token: expectedActor === 'agent' ? daemon.ipcToken : undefined,
      expectedActor,
    });
  }
  const result = await client.execute(operation, input);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((error) => { process.stderr.write(`${JSON.stringify(failure(error))}\n`); process.exitCode = 1; });
