import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { t3ThreadIdSchema } from '../../../contracts/agent-providers.js';
import { T3CodeConnector } from '../../agent/t3code.js';
import { t3Configuration } from '../../agent/t3code-config.js';
import type { TargetDiscoveryContext } from '../../agent/provider-contract.js';
import { readPrivateFile, writePrivateFile } from '../private-storage.js';
import { type BridgeProject } from './protocol.js';
import { bridgeHash } from './targets.js';

const bindingSchema = z.strictObject({
  root: z.string().min(1).max(4096).refine(value => path.isAbsolute(value) && !/[\p{Cc}]/u.test(value)),
  binding: z.strictObject({ instanceId: z.string().min(1).max(128), projectId: t3ThreadIdSchema }).optional(),
});
type LocalBinding = z.infer<typeof bindingSchema>;

const bindingFile = (directory: string, project: BridgeProject) =>
  path.join(directory, 't3-' + bridgeHash([project.projectKey, project.workingCopyId]) + '.json');

export async function currentLocalBinding(directory: string, project: BridgeProject) {
  const stored = await readPrivateFile(bindingFile(directory, project), 8192);
  if (!stored) return;
  const binding = bindingSchema.parse(JSON.parse(stored));
  if (await realpath(binding.root).catch(() => undefined) !== binding.root || !await isDirectory(binding.root)) return;
  return binding;
}

function isDirectory(root: string) {
  return stat(root).then(entry => entry.isDirectory(), () => false);
}

export function localT3(directory: string, env: NodeJS.ProcessEnv) {
  const config = t3Configuration('local', directory, env);
  return config && new T3CodeConnector(config, directory);
}

export function localContext(origin: string, scope: BridgeProject, local: LocalBinding): TargetDiscoveryContext {
  return { ...local, workingCopyId: scope.workingCopyId, origin, session: 'personal-bridge', userAgent: '', hostEnabled: false, verifyWorktree: true };
}

export async function bindLocalT3(options: {
  origin: string; directory: string; project: BridgeProject; root: string; threadId?: string; env: NodeJS.ProcessEnv;
}): Promise<void> {
  const { directory, origin, project, threadId } = options;
  const root = await realpath(path.resolve(options.root)).catch(() => undefined);
  if (!root || !await isDirectory(root) || !bindingSchema.safeParse({ root }).success) {
    throw new DesignError('invalid_input', 'Choose a local working copy directory.');
  }
  const t3 = localT3(directory, options.env);
  if (!t3) throw new DesignError('service_unavailable', 'T3 Code delivery is disabled on this installation.');
  const context = localContext(origin, project, { root });
  const local: LocalBinding = { root };
  if (threadId) {
    const confirmed = await t3.bind(context, threadId, true).catch(() => undefined);
    if (!confirmed) throw new DesignError('missing_reference', 'The selected T3 Code thread is unavailable in this working copy.');
    local.binding = confirmed.binding;
  } else {
    const result = await t3.listTargets(context);
    if (!['ready', 'no_threads'].includes(result.provider.state)) {
      throw new DesignError('service_unavailable', 'T3 Code could not identify the project from this directory. Choose its thread with --thread.');
    }
    const projects = new Set(result.targets.flatMap(({ identity }) => identity && 'projectId' in identity ? [identity.projectId] : []));
    if (projects.size > 1) {
      throw new DesignError('invalid_input', 'Several T3 Code projects match this directory. Choose its thread with --thread.');
    }
    const [projectId] = projects;
    const instanceId = result.targets[0]?.target.instanceId;
    if (projectId && instanceId) local.binding = { instanceId, projectId };
  }
  await writePrivateFile(bindingFile(directory, project), JSON.stringify(bindingSchema.parse(local)));
}
