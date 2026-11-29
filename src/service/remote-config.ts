import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { validateOrigins } from '../contracts/origins.js';
import { isMissing, readProjectBytes } from '../project/paths.js';
import type { ProjectWorkspace } from '../project/workspace.js';

export interface RemoteConfiguration {
  controlOrigin: string;
  previewOrigin: string;
  bindHost: string;
  allowPrivateHttp?: boolean;
  webhook?: { url: string; secret: string };
}

export function validateRemote(configuration: RemoteConfiguration): void {
  validateOrigins(configuration, 'remote', configuration.allowPrivateHttp);
  if (configuration.webhook) {
    const endpoint = URL.parse(configuration.webhook.url);
    if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash || configuration.webhook.secret.length < 32) {
      throw new DesignError('invalid_input', 'A webhook requires an HTTPS URL and a signing key of at least 32 characters');
    }
  }
}

export async function assertManagedRegistry(workspace: ProjectWorkspace): Promise<void> {
  const root = await realpath(workspace.workspaceRoot);
  const registry = z.object({ systems: z.array(z.object({ rootPath: z.string(), gitRoot: z.string().optional() })) });
  const systems = await readProjectBytes(root, 'design-systems.json', true).then(
    bytes => registry.parse(JSON.parse(bytes.toString())).systems,
    error => { if (isMissing(error)) return []; throw error; },
  );
  const roots = [...await workspace.listWorkingCopies(), ...systems].flatMap(item => [item.rootPath, item.gitRoot]);
  for (const directory of roots) {
    if (!directory) continue;
    const canonical = await realpath(directory);
    const relative = path.relative(root, canonical);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || path.normalize(directory) !== canonical) {
      throw new DesignError('forbidden_path', 'Remote registry roots must be inside the design workspace');
    }
  }
}
