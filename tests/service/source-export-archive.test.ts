import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { writeSourceArchive, type ArchiveMember } from '../../src/source-export/archive.js';
import { sourceArchiveSize } from '../../src/source-export/manifest.js';
import { unlimitedExportBudget } from './source-export-fixture.js';

const chunk = Buffer.alloc(64 * 1024, 0x59);
function fixture(size: number, name: string): ArchiveMember {
 const digest = createHash('sha256');
 for (let remaining = size; remaining > 0; remaining -= Math.min(remaining, chunk.length)) digest.update(chunk.subarray(0, Math.min(remaining, chunk.length)));
 return { path: `project/${name}`, size, sha256: `sha256:${digest.digest('hex')}`, async *read() {
  for (let remaining = size; remaining > 0; remaining -= Math.min(remaining, chunk.length)) yield chunk.subarray(0, Math.min(remaining, chunk.length));
 } };
}

test('streams a STORE archive above 64 MiB with correct member hashes and a synced receipt', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-archive-'));
 const target = path.join(root, 'owned.part');
 const file = await open(target, 'wx', 0o600);
 const members = [fixture(34 * 1024 * 1024, 'one.bin'), fixture(33 * 1024 * 1024 + 7, 'two.bin')];
 const manifest = Buffer.from(JSON.stringify({ files: members.map(({ path: name, size, sha256 }) => ({ path: name, size, sha256 })) }));
 const before = process.memoryUsage().rss, cpu = process.cpuUsage(), started = performance.now();
 try {
  const receipt = await writeSourceArchive(file, members, manifest, unlimitedExportBudget);
  expect(receipt.size).toBeGreaterThan(64 * 1024 * 1024);
  expect((await stat(target)).size).toBe(receipt.size);
  expect(sourceArchiveSize(members, manifest.length)).toBe(receipt.size);
  const script = 'import hashlib,json,sys,zipfile\np=sys.argv[1]\nh=hashlib.sha256()\nwith open(p,"rb") as f:\n while b:=f.read(65536): h.update(b)\nwith zipfile.ZipFile(p) as z:\n m=json.loads(z.read("export-manifest.json"))\n for e in m["files"]:\n  d=hashlib.sha256(); n=0\n  with z.open(e["path"]) as f:\n   while b:=f.read(65536): d.update(b); n+=len(b)\n  assert n==e["size"] and "sha256:"+d.hexdigest()==e["sha256"]\nprint("sha256:"+h.hexdigest())';
  const checked = await promisify(execFile)('python3', ['-B', '-c', script, target], { timeout: 30000 });
  expect(checked.stdout.trim()).toBe(receipt.sha256);
  const time = process.cpuUsage(cpu);
  console.log(JSON.stringify({ fixture: 'portable-source-stream', bytes: receipt.size, rssDeltaBytes: process.memoryUsage().rss - before, peakRssBytes: process.resourceUsage().maxRSS * 1024, cpuMicros: time.user + time.system, elapsedMs: Math.round(performance.now() - started) }));
 } finally { await file.close(); await rm(root, { recursive: true, force: true }); }
}, 45000);

test('rejects a member changed after inventory instead of returning a receipt', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-archive-'));
 const file = await open(path.join(root, 'owned.part'), 'wx', 0o600);
 try {
  const member = fixture(5, 'changed');
  await expect(writeSourceArchive(file, [{ ...member, sha256: `sha256:${'0'.repeat(64)}` }], Buffer.from('{}'), unlimitedExportBudget)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
 } finally { await file.close(); await rm(root, { recursive: true, force: true }); }
});
