import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const script = '#!/bin/sh\nexec "$HELPRA_ASKPASS_NODE" "$HELPRA_ASKPASS_CLIENT" "$@"\n';
const client = fileURLToPath(new URL('./askpass-client.mjs', import.meta.url));
const command = z.strictObject({ capability: z.string(), prompt: z.string() });
const maxPrompt = 4096;

export async function withGitCredential<T>(remote: URL, account: string, secret: string,
  directory: string, use: (environment: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  // Keep socket paths below the Unix limit, including on long state directories.
  const privateDir = process.platform !== 'win32' && Buffer.byteLength(path.join(directory, 'credential')) >= 100
    ? await mkdtemp(path.join(tmpdir(), 'hd-askpass-')) : directory;
  const capability = randomBytes(24).toString('hex');
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\helpra-git-' + capability : path.join(privateDir, 'credential');
  const executable = path.join(directory, 'askpass');
  const passwordUrl = new URL(remote);
  passwordUrl.username = account;
  const usernamePrompt = `Username for '${remote.href}': `;
  const passwordPrompt = `Password for '${passwordUrl.href}': `;
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let request = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      request += chunk;
      if (request.length > maxPrompt) socket.destroy();
    });
    socket.once('end', () => {
      try {
        const { capability: proof, prompt } = command.parse(JSON.parse(request) as unknown);
        if (proof === capability && prompt === usernamePrompt) return socket.end(account + '\n');
        if (proof === capability && prompt === passwordPrompt) return socket.end(secret + '\n');
      } catch { /* Unknown prompts never receive an answer. */ }
      socket.end();
    });
  });
  try {
    await writeFile(executable, script, { flag: 'wx', mode: 0o700 });
    server.listen(pipe);
    await once(server, 'listening');
    return await use({ GIT_ASKPASS: executable, HELPRA_ASKPASS_PIPE: pipe, HELPRA_ASKPASS_CAPABILITY: capability,
      HELPRA_ASKPASS_NODE: process.execPath, HELPRA_ASKPASS_CLIENT: client });
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (privateDir !== directory) await rm(privateDir, { recursive: true, force: true });
  }
}
