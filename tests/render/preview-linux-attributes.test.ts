import { spawnSync } from 'node:child_process';
import { mkdtemp, link, open, rm, writeFile } from 'node:fs/promises';
import { fstatSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import koffi from 'koffi';
import { expect, it } from 'vitest';
import { linuxLinkLease } from '../../src/render/preview-linux-link-lease.js';

it.skipIf(process.platform !== 'linux').each([
 { field: 'mode', command: 'chmod', args: ['0600'] },
 { field: 'atime', command: 'touch', args: ['-h', '-a', '-t', '202001020304.05'] },
 { field: 'mtime', command: 'touch', args: ['-h', '-m', '-t', '202001020304.05'] },
])('rejects a peer updating only $field during a shared unlink', async ({ field, command, args }) => {
 const dir = await mkdtemp(path.join(tmpdir(), 'preview-attribute-witness-'));
 try {
  const file = path.join(dir, 'file'), alias = path.join(dir, 'alias');
  await writeFile(file, 'asset', { mode: 0o600 });
  await link(file, alias);
  const handle = await open(file);
  try {
   const before = await handle.stat({ bigint: true });
   const withLease = linuxLinkLease(koffi.load(null));
   expect(() => withLease(handle.fd, String(before.ctimeNs), () => {
    const peer = spawnSync(command, [...args, file], { timeout: 5000 });
    expect(peer.status).toBe(0);
    unlinkSync(alias);
    return String(fstatSync(handle.fd, { bigint: true }).ctimeNs);
   })).toThrow(/metadata change/);
   const after = await handle.stat({ bigint: true });
   expect(after.atimeNs !== before.atimeNs).toBe(field === 'atime');
   expect(after.mtimeNs !== before.mtimeNs).toBe(field === 'mtime');
   expect(after.nlink).toBe(1n);
  } finally { await handle.close(); }
 } finally { await rm(dir, { recursive: true, force: true }); }
});
