import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../src/project/paths.js';
import { externalCliEnv, spawnCredentialCli } from './external-cli.js';
import type { ExternalEditorFixture } from './external-editor.js';

export function bridgeCliEnv(fx: ExternalEditorFixture, local: string, overrides?: NodeJS.ProcessEnv) {
  const { NODE_OPTIONS, NODE_USE_ENV_PROXY, NODE_EXTRA_CA_CERTS, HELPRA_TEST_EXTERNAL_HOST, HELPRA_DESIGN_CREDENTIALS_DIR,
    HELPRA_DESIGN_CREDENTIAL_STORAGE, ...localEnv } = externalCliEnv(fx, path.join(local, 'login'));
  return { ...localEnv, ...Object.fromEntries(Object.entries(overrides ?? {}).filter((pair): pair is [string, string] => pair[1] !== undefined)),
    NODE_OPTIONS, NODE_USE_ENV_PROXY, NODE_EXTRA_CA_CERTS, HELPRA_TEST_EXTERNAL_HOST, HELPRA_DESIGN_CREDENTIALS_DIR,
    HELPRA_DESIGN_CREDENTIAL_STORAGE, HELPRA_DESIGN_BRIDGE_DIR: path.join(local, 'bridge') };
}

export function bridgeCli(fx: ExternalEditorFixture, env: Record<string, string>, args: string[] = [], action: string[] = []) {
  const process = spawnCredentialCli(['bridge', ...action, '--origin', fx.controlOrigin, ...args], env);
  return { ...process, async close() { process.child.kill('SIGTERM'); await process.exited; } };
}

export async function orcaCliFixture(directory: string, origin: string) {
  await mkdir(directory, { recursive: true });
  const command = path.join(directory, 'orca fixture');
  await copyFile(new URL('./external-orca-cli.mjs', import.meta.url), command);
  await chmod(command, 0o700);
  const configure = (options?: { origin?: string; enabled?: boolean; workingCopyId?: string; failedSibling?: boolean }) =>
    writeFile(path.join(directory, 'settings.json'), JSON.stringify({ origin, enabled: true, ...options }));
  await configure();
  const entries = z.array(z.object({ body: z.string(), target: z.string() }));
  return { env: { ORCA_CLI_COMMAND: command, HELPRA_TEST_ORCA_STATE: directory }, configure,
    async sends() {
      const text = await readFile(path.join(directory, 'sent.jsonl'), 'utf8').catch(error => { if (isMissing(error)) return ''; throw error; });
      return entries.parse(text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
    },
  };
}
