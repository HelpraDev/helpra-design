import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import sharp from 'sharp';
import { checkpointReview, listReviewMembers } from '../../src/source-export/review-checkpoint.js';
import { revision, setup } from '../review/fixture.js';
import { unlimitedExportBudget } from './source-export-fixture.js';

// The durable export spool requires POSIX directory fsync and inode accounting.
test.runIf(process.platform !== 'win32')('review checkpoint freezes thread version and matching attachment while later replies wait', async () => {
 const fixture = await setup(), stage = await mkdtemp(path.join(tmpdir(), 'review-checkpoint-'));
 try {
  const thread = await fixture.service.createThread({ ...fixture.input, originalCaptureId: 'capture_one' }, 'human');
  const release = await fixture.service.acquireMutationLease('wc_one');
  let replyDone = false;
  const reply = fixture.service.replyThread({ workingCopyId: 'wc_one', threadId: thread.id, expectedThreadVersion: thread.threadVersion, body: 'Later reply' }, 'human').then(value => { replyDone = true; return value; });
  let checkpoint;
  try {
   const files = await listReviewMembers(fixture.root);
   checkpoint = await checkpointReview(fixture.root, stage, files, [revision], 'project_one', unlimitedExportBudget);
   expect(replyDone).toBe(false);
   expect(checkpoint.threads).toEqual([{ id: thread.id, version: 1 }]);
   expect(checkpoint.members).toHaveLength(3);
  } finally { await release(); }
  expect((await reply).threadVersion).toBe(2);
  const frozen = JSON.parse(await readFile(path.join(stage, '.system/review/threads', `${thread.id}.json`), 'utf8')) as { threadVersion: number };
  expect(frozen.threadVersion).toBe(1);
  expect(checkpoint.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
 } finally { await rm(stage, { recursive: true, force: true }); await rm(fixture.root, { recursive: true, force: true }); }
}, 10000);

test.runIf(process.platform !== 'win32')('review checkpoint rejects non-PNG attachment even if its matching digest was rewritten', async () => {
 const fixture = await setup(), stage = await mkdtemp(path.join(tmpdir(), 'review-checkpoint-'));
 try {
  const thread = await fixture.service.createThread({ ...fixture.input, originalCaptureId: 'capture_one' }, 'human');
  if (!thread.originalCapture) throw new Error('Fixture lacks attachment');
  const id = thread.originalCapture.id, bytes = Buffer.alloc(11, 1);
  const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const attachmentPath = path.join(fixture.root, '.system/review/attachments', `${id}.json`);
  const threadPath = path.join(fixture.root, '.system/review/threads', `${thread.id}.json`);
  const attachment = JSON.parse(await readFile(attachmentPath, 'utf8')) as { sha256: string };
  const savedThread = JSON.parse(await readFile(threadPath, 'utf8')) as { originalCapture: { sha256: string } };
  attachment.sha256 = sha256; savedThread.originalCapture.sha256 = sha256;
  await writeFile(path.join(fixture.root, '.system/review/attachments', `${id}.png`), bytes);
  await writeFile(attachmentPath, JSON.stringify(attachment)); await writeFile(threadPath, JSON.stringify(savedThread));
  await expect(checkpointReview(fixture.root, stage, await listReviewMembers(fixture.root), [revision], 'project_one', unlimitedExportBudget)).rejects.toMatchObject({ code: 'export_corrupt' });
 } finally { await rm(stage, { recursive: true, force: true }); await rm(fixture.root, { recursive: true, force: true }); }
}, 10000);

test.runIf(process.platform !== 'win32')('review checkpoint refuses missing history or changed attachment evidence', async () => {
 const fixture = await setup(), stage = await mkdtemp(path.join(tmpdir(), 'review-checkpoint-'));
 try {
  const thread = await fixture.service.createThread({ ...fixture.input, originalCaptureId: 'capture_one' }, 'human');
  const files = await listReviewMembers(fixture.root);
  await expect(checkpointReview(fixture.root, stage, files, [], 'project_one', unlimitedExportBudget)).rejects.toMatchObject({ code: 'export_corrupt' });
  await rm(stage, { recursive: true, force: true });
  await import('node:fs/promises').then(fs => fs.mkdir(stage));
  const image = thread.originalCapture;
  if (!image) throw new Error('Fixture lacks attachment');
  await writeFile(path.join(fixture.root, '.system/review/attachments', `${image.id}.png`), Buffer.alloc(11, 1));
  await expect(checkpointReview(fixture.root, stage, await listReviewMembers(fixture.root), [revision], 'project_one', unlimitedExportBudget)).rejects.toMatchObject({ code: 'export_corrupt' });
 } finally { await rm(stage, { recursive: true, force: true }); await rm(fixture.root, { recursive: true, force: true }); }
}, 10000);

test.runIf(process.platform !== 'win32')('review checkpoint preserves a content-addressed WebP attached to a comment', async () => {
 const fixture = await setup(), stage = await mkdtemp(path.join(tmpdir(), 'review-checkpoint-'));
 try {
  const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#c68560' } }).webp().toBuffer();
  if (!fixture.service.uploadReviewImage) throw new Error('Review image upload is unavailable');
  const attachment = await fixture.service.uploadReviewImage({
   workingCopyId: 'wc_one', fileName: 'reference.webp', mimeType: 'image/webp', base64: image.toString('base64'),
  });
  const thread = await fixture.service.createThread({ ...fixture.input, body: '', attachmentIds: [attachment.id] }, 'human');
  const checkpoint = await checkpointReview(fixture.root, stage, await listReviewMembers(fixture.root), [revision], 'project_one', unlimitedExportBudget);
  expect(checkpoint.threads).toEqual([{ id: thread.id, version: 1 }]);
  expect(checkpoint.members).toEqual(expect.arrayContaining([
   expect.objectContaining({ relative: `.system/review/attachments/${attachment.id}.json` }),
   expect.objectContaining({ relative: `.system/review/attachments/${attachment.sha256}.webp`, sha256: `sha256:${attachment.sha256}` }),
  ]));
 } finally { await rm(stage, { recursive: true, force: true }); await rm(fixture.root, { recursive: true, force: true }); }
}, 10000);
