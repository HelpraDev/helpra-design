import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { cp, link, mkdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { serverFixture } from './server-harness.js';
import { prepareCutoverPublication, readCutoverProof, validateAssembledPublication } from '../../src/publication/cutover.js';
import { cutoverProofSchema } from '../../src/publication/cutover.schemas.js';
import type { CutoverProof } from '../../src/publication/cutover.types.js';
import { validateStorePublication } from '../../src/publication/validate-store.js';
import { loadProject } from '../../src/project/format.js';
import { ensureRevisionSnapshot, historyPrefix, scanRevision } from '../../src/project/revisions.js';

const hook = vi.hoisted(() => {
 const value: { afterAudit?: () => Promise<void> } = {};
 return value;
});
vi.mock('../../src/publication/durable.js', async importOriginal => {
 const actual = await importOriginal<typeof import('../../src/publication/durable.js')>();
 return { ...actual, auditPublicationDurable: async (root: string) => {
  const value = await actual.auditPublicationDurable(root), callback = hook.afterAudit;
  hook.afterAudit = undefined; await callback?.(); return value;
 } };
});

describe('host-private prepared-source cutover', () => {
 let f: Awaited<ReturnType<typeof serverFixture>>, proof: CutoverProof, proofFile: string;
 const binding = { candidateId: 'c'.repeat(64), validatorImage: `sha256:${'a'.repeat(64)}` };
 beforeAll(async () => {
  f = await serverFixture();
  for (const root of Object.values(f.roots)) {
   const loaded = await loadProject(root);
   await ensureRevisionSnapshot(root, await scanRevision(root, loaded.manifest, f.gitCommit), { provenance: 'rollback' });
  }
  const prepared = await prepareCutoverPublication(f.storeRoot, f.gitCommit, binding);
  proof = prepared.proof; proofFile = path.join(f.directory, 'private-proof.json');
  await writeFile(proofFile, JSON.stringify(proof), { mode: 0o600 });
 });
 afterAll(async () => { hook.afterAudit = undefined; if (f) await rm(f.directory, { recursive: true, force: true }); });
 const assembled = () => validateAssembledPublication(f.storeRoot, f.gitCommit, binding, proof);

 test('produces exactly the full audit receipt with fresh history/durable fields', async () => {
  expect(await readCutoverProof(proofFile, f.storeRoot)).toEqual(proof);
  expect(await assembled()).toEqual(await validateStorePublication(f.storeRoot, f.gitCommit));
  expect(proof.catalogs.works).not.toHaveProperty('history');
  expect(proof.catalogs.works).not.toHaveProperty('durable');
  expect(cutoverProofSchema.safeParse({ ...proof, history: {} }).success).toBe(false);
 });

 test.each([path.posix.join('design-catalog', 'works', 'src/landing.html'), 'README.md', 'design-system/system.json', 'design-catalog/skills/helpra-design/SKILL.md'])('rejects changed portable bytes in %s despite unchanged HEAD', async relative => {
  const filename = path.join(f.storeRoot, relative), original = await readFile(filename);
  await writeFile(filename, Buffer.concat([original, Buffer.from('\n')]));
  try { await expect(assembled()).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await writeFile(filename, original); }
 });

 test('does not use mtime or size as a source proof', async () => {
  const filename = path.join(f.roots.works, 'src/landing.html'), original = await readFile(filename), previous = await stat(filename);
  const changed = Buffer.from(original); if (!changed.length) throw new Error('Need source fixture');
  changed[0] = changed.readUInt8(0) ^ 1;
  await writeFile(filename, changed); await utimes(filename, previous.atime, previous.mtime);
  try { await expect(assembled()).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await writeFile(filename, original); }
 });

 test('rejects added and missing portable members', async () => {
  const added = path.join(f.storeRoot, 'unexpected.txt'), removed = path.join(f.storeRoot, 'README.md');
  await writeFile(added, 'unrelated portable member');
  try { await expect(assembled()).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await rm(added); }
  const bytes = await readFile(removed); await rm(removed);
  try { await expect(assembled()).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await writeFile(removed, bytes); }
 });

 test('rejects a different candidate, validator image, nonce or target commit', async () => {
  for (const changed of [{ ...binding, candidateId: 'd'.repeat(64) }, { ...binding, validatorImage: `sha256:${'b'.repeat(64)}` }]) {
   await expect(validateAssembledPublication(f.storeRoot, f.gitCommit, changed, proof)).rejects.toMatchObject({ code: 'publication_invalid' });
  }
  await expect(validateAssembledPublication(f.storeRoot, 'f'.repeat(40), binding, proof)).rejects.toMatchObject({ code: 'publication_invalid' });
  const other = path.join(f.directory, 'other-candidate'); await cp(f.storeRoot, other, { recursive: true });
  try { await expect(validateAssembledPublication(other, f.gitCommit, binding, proof)).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await rm(other, { recursive: true }); }
 });

 test('rejects a moved Git HEAD with identical portable bytes', async () => {
  await f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'different source identity');
  try { await expect(assembled()).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await f.git('checkout', '--detach', f.gitCommit); }
 });

 test('rechecks portable bytes after the durable audit', async () => {
  const filename = path.join(f.storeRoot, 'README.md'), original = await readFile(filename);
  hook.afterAudit = () => writeFile(filename, 'changed during audit');
  try { await expect(assembled()).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { hook.afterAudit = undefined; await writeFile(filename, original); }
 });

 test('audits every saved historical file and leaves corrupt evidence intact', async () => {
  const filename = path.join(f.roots.works, historyPrefix(proof.catalogs.works.contentRevision), 'files/src/coverage-samples.html');
  const original = await readFile(filename); await writeFile(filename, 'corrupt unrelated history');
  try {
   await expect(assembled()).rejects.toMatchObject({ code: 'snapshot_unavailable' });
   await expect(validateStorePublication(f.storeRoot, f.gitCommit)).rejects.toMatchObject({ code: 'snapshot_unavailable' });
   expect(await readFile(filename, 'utf8')).toBe('corrupt unrelated history');
  } finally { await writeFile(filename, original); }
 });

 test('includes valid history and mutable overlay changes made after preparation', async () => {
  const root = f.roots.works, filename = path.join(root, 'src/landing.html'), original = await readFile(filename);
  await writeFile(filename, Buffer.concat([original, Buffer.from('\n')]));
  const loaded = await loadProject(root), revision = await scanRevision(root, loaded.manifest);
  await ensureRevisionSnapshot(root, revision, { provenance: 'rollback' }); await writeFile(filename, original);
  const late = ['.system/review/late.json', '.system/local/late.json', 'exports/late.svg'];
  for (const relative of late) { await mkdir(path.dirname(path.join(root, relative)), { recursive: true }); await writeFile(path.join(root, relative), 'owned late evidence'); }
  try {
   const receipt = await assembled(), full = await validateStorePublication(f.storeRoot, f.gitCommit);
   expect(receipt).toEqual(full); expect(receipt.catalogs.works.history.snapshots).toBe(2);
   expect(receipt.catalogs.works.contentRevision).toBe(proof.catalogs.works.contentRevision);
  } finally {
   await rm(path.join(root, historyPrefix(revision.contentRevision)), { recursive: true });
   for (const relative of late) await rm(path.join(root, relative));
  }
 });

 test('never accepts a proof file supplied by the candidate or through a link', async () => {
  const supplied = path.join(f.storeRoot, '.system-proof.json'); await writeFile(supplied, JSON.stringify(proof));
  try { await expect(readCutoverProof(supplied, f.storeRoot)).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await rm(supplied); }
  const alias = path.join(f.directory, 'proof-link'); await symlink(proofFile, alias);
  try { await expect(readCutoverProof(alias, f.storeRoot)).rejects.toBeDefined(); }
  finally { await rm(alias); }
  await link(proofFile, alias);
  try { await expect(readCutoverProof(alias, f.storeRoot)).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await rm(alias); }
 });

 test('the actual validator CLI prepares a private proof and assembles the same receipt', async () => {
  const run = promisify(execFile), directory = path.join(f.directory, 'cli-private'); await mkdir(directory);
  const prepared = path.join(directory, 'proof.json'), output = path.join(directory, 'receipt.json');
  const argumentsBefore = ['--import', 'tsx', 'src/publication/cli.ts', '--store-root', f.storeRoot, '--git-commit', f.gitCommit,
   '--output', output, '--candidate-id', binding.candidateId, '--validator-image', binding.validatorImage];
  expect((await run(process.execPath, [...argumentsBefore, '--proof-output', prepared])).stdout).toBe('publication_valid\n');
  expect((await run(process.execPath, [...argumentsBefore, '--prepared-proof', prepared])).stdout).toBe('publication_valid\n');
  expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(await validateStorePublication(f.storeRoot, f.gitCommit));
  const supplied = path.join(f.storeRoot, 'project-proof.json');
  await expect(run(process.execPath, [...argumentsBefore, '--proof-output', supplied])).rejects.toMatchObject({ stderr: 'invalid_input\n' });
  await expect(readFile(supplied)).rejects.toMatchObject({ code: 'ENOENT' });
 });
});
