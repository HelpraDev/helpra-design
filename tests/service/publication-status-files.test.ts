import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { link, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { PublicationPublisher } from '../../src/publication/publish.js';
import { readPublicationJob } from '../../src/publication/publish-status.js';
import { currentPublication } from '../../src/service/status-current.js';
import { publicationStatusFixture } from './publication-status-harness.js';

test.runIf(process.platform !== 'win32')('status lookup fails closed on unsafe or incomplete authoritative storage', async () => {
 const root = await mkdtemp(path.join(tmpdir(), 'status-files-'));
 const token = 'p'.repeat(43), controlOrigin = 'https://control.example.invalid';
 const fixture = await publicationStatusFixture(root, () => 'http://127.0.0.1:1', controlOrigin, 'r'.repeat(43), token);
 try {
  const publisher = new PublicationPublisher({ ...fixture.publish, gateway: { origin: fixture.statusOrigin, controlOrigin, publisherToken: token } });
  await publisher.initialize();
  const input = { operationId: 'unsafe', repository: 'example-org/design-assets' as const, branch: 'dev' as const, sourceCommit: 'a'.repeat(40), expected: { sourceCommit: 'b'.repeat(40), storeTreeDigest: `sha256:${'c'.repeat(64)}` } };
  await publisher.request(input);
  const reservation = path.join(fixture.directories.reservationDirectory, 'unsafe.json');
  const original = await readFile(reservation), outside = path.join(root, 'outside');
  await writeFile(outside, 'private-fixture');
  const attacks = [
   async () => symlink(outside, reservation),
   async () => link(outside, reservation),
   async () => writeFile(reservation, 'x'.repeat(8193)),
   async () => { await promisify(execFile)('mkfifo', [reservation]); },
  ];
  for (const [index, replace] of attacks.entries()) {
   await rm(reservation); await replace();
   const started = performance.now();
   if (index === 3) {
    const script = 'import {readPublicationJob} from "./src/publication/publish-status.ts"; try { await readPublicationJob(JSON.parse(process.argv[1]), "unsafe"); process.exitCode=1; } catch (error) { if (error.code !== "service_unavailable") process.exitCode=1; }';
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify(fixture.directories)], { timeout: 2000, killSignal: 'SIGKILL' });
   } else await expect(readPublicationJob(fixture.directories, input.operationId)).rejects.toMatchObject({ code: 'service_unavailable' });
   expect(performance.now() - started).toBeLessThan(2000);
   await rm(reservation); await writeFile(reservation, original);
  }
  expect(await readFile(outside, 'utf8')).toBe('private-fixture');
  const marker = path.join(fixture.directories.identityDirectory, 'ready.json');
  await rename(marker, marker + '.saved');
  await expect(readPublicationJob(fixture.directories, input.operationId)).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(publisher.request(input)).rejects.toMatchObject({ code: 'service_unavailable' });
  await rename(marker + '.saved', marker);
  const journal = path.join(fixture.directories.identityDirectory, 'identity.sqlite-journal');
  await rename(journal, journal + '.saved');
  await expect(readPublicationJob(fixture.directories, 'unknown-id')).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(publisher.request(input)).rejects.toMatchObject({ code: 'service_unavailable' });
  await rename(journal + '.saved', journal);
  await writeFile(journal, Buffer.alloc(8, 1));
  await expect(readPublicationJob(fixture.directories, input.operationId)).rejects.toMatchObject({ code: 'service_unavailable' });
  await expect(readPublicationJob(fixture.directories, 'unknown-id')).rejects.toMatchObject({ code: 'service_unavailable' });
 } finally { await fixture.close(); await rm(root, { recursive: true, force: true }); }
}, 20000);

test('current publication becomes unknown within the one-second main-service budget', async () => {
 const upstream = createServer(() => {});
 await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
 const address = upstream.address();
 if (!address || typeof address === 'string') throw new Error('fixture did not bind');
 try {
  const started = performance.now();
  expect(await currentPublication(`http://127.0.0.1:${address.port}`, 'https://control.example.invalid', 'r'.repeat(43))).toEqual({ state: 'unknown' });
  expect(performance.now() - started).toBeLessThan(2500);
 } finally { upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
}, 5000);
