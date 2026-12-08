import { spawn } from 'node:child_process';
import path from 'node:path';
import { cli, controlHost } from './external-network.js';
import type { ExternalEditorFixture } from './external-editor.js';

export function externalCliEnv(fixture: ExternalEditorFixture, directory: string) {
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]));
  const preload = new URL('./external-cli-dns.mjs', import.meta.url).href;
  return { ...env, NODE_OPTIONS: `--max-old-space-size=4096 --import=${preload}`,
    NODE_EXTRA_CA_CERTS: path.join(fixture.directory, 'ca.pem'), NODE_USE_ENV_PROXY: '0',
    HELPRA_TEST_EXTERNAL_HOST: controlHost, HELPRA_DESIGN_CREDENTIALS_DIR: directory, HELPRA_DESIGN_CREDENTIAL_STORAGE: 'file' };
}

export function spawnCredentialCli(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += String(chunk); });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += String(chunk); });
  const exited = new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  return { child, exited, stderr: () => stderr };
}
