import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { acquireExportLease } from '../../src/source-export/lease.js';

test('the kernel lease protects a live child and recovers a stale marker even when its PID is live', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-lease-'));
 const script = "import {acquireExportLease} from './src/source-export/lease.ts'; await acquireExportLease(process.argv[1]); process.stdout.write('ready\\n'); process.stdin.resume();";
 const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, root], { stdio: ['pipe', 'pipe', 'ignore'] });
 let exited = false;
 const exit = new Promise<void>((resolve, reject) => {
  child.once('error', reject); child.once('exit', () => { exited = true; resolve(); });
 });
 const ready = new Promise<void>((resolve, reject) => {
  child.stdout.once('data', value => value.toString() === 'ready\n' ? resolve() : reject(new Error('Unexpected child output')));
  child.once('error', reject);
  child.once('exit', () => reject(new Error('Lease child stopped before readiness')));
 });
 const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
 try {
  await ready;
  await expect(acquireExportLease(root)).rejects.toMatchObject({ code: 'export_busy' });
  const marker = path.join(root, '.prepare.lock', 'owner.json');
  const old = JSON.parse(await readFile(marker, 'utf8')) as { schemaVersion: number; pid: number; token: string };
  expect(old.schemaVersion).toBe(2);
  await writeFile(marker, JSON.stringify({ ...old, pid: 2147483647 }));
  await expect(acquireExportLease(root)).rejects.toMatchObject({ code: 'export_busy' });
  child.kill('SIGKILL'); await exit;
  // This is a deterministic PID-reuse fixture, not a host or container restart.
  await writeFile(marker, JSON.stringify({ ...old, pid: process.pid }));
  const release = await acquireExportLease(root);
  try {
   expect(await readFile(path.join(root, `.prepare-retired-${old.token}`, 'owner.json'), 'utf8')).toContain(String(process.pid));
   await expect(acquireExportLease(root)).rejects.toMatchObject({ code: 'export_busy' });
  } finally { await release(); await release(); }
  const again = await acquireExportLease(root); await again();
 } finally {
  clearTimeout(timer);
  if (!exited) { child.kill('SIGKILL'); await exit; }
  await rm(root, { recursive: true, force: true });
 }
}, 20000);

test('ambiguous legacy owners and unsafe kernel lock files are preserved', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'source-lease-legacy-'));
 try {
  const lock = path.join(root, '.prepare.lock'), marker = path.join(lock, 'owner.json');
  await mkdir(lock, { mode: 0o700 });
  const bytes = JSON.stringify({ pid: process.pid, token: randomUUID() });
  await writeFile(marker, bytes, { mode: 0o600 });
  await expect(acquireExportLease(root)).rejects.toMatchObject({ code: 'export_busy' });
  expect(await readFile(marker, 'utf8')).toBe(bytes);
  await rm(lock, { recursive: true });
  await rm(path.join(root, '.prepare.flock'));
  const target = path.join(root, 'owned'); await writeFile(target, 'unchanged');
  await symlink(target, path.join(root, '.prepare.flock'));
  await expect(acquireExportLease(root)).rejects.toMatchObject({ code: 'export_busy' });
  expect(await readFile(target, 'utf8')).toBe('unchanged');
  await unlink(path.join(root, '.prepare.flock'));
  await link(target, path.join(root, '.prepare.flock'));
  await expect(acquireExportLease(root)).rejects.toMatchObject({ code: 'export_busy' });
  expect(await readFile(target, 'utf8')).toBe('unchanged');
 } finally { await rm(root, { recursive: true, force: true }); }
});
