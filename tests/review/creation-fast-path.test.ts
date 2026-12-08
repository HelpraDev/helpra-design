import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commentSubmissionId, maxSubmissionClockLeadMs, submissionClockAhead, submissionNotSaved, submissionRetryDetails } from '../../src/contracts/comment-submission.js';
import { maxStoredRejections } from '../../src/review/thread-rejections.js';
import { browserCreationReceipt } from '../../src/review/thread-creation-receipt.js';
import { createThreadInputSchema, type CreateThreadInput } from '../../src/contracts/review.js';
import { createReviewService } from '../../src/review/index.js';
import { setup, type Fixture } from './fixture.js';

let f: Fixture;
beforeEach(async () => { f = await setup(); });
afterEach(async () => { await rm(f.root, { recursive: true, force: true }); });

function region(): CreateThreadInput {
  return { ...f.input, submissionId: randomUUID(), changeScope: { kind: 'artboard', artboardId: 'board_one' },
    target: { projectId: 'project_one', artboardId: 'board_one', kind: 'region', rect: { x: 5, y: 60, width: 80, height: 40 } } };
}

it('uses saved selection evidence for a browser submission without running a full snapshot audit', async () => {
  const verify = vi.fn(async () => {});
  f.evidence.verifySavedRender = verify;
  const audit = vi.spyOn(f.workspace, 'ensureSnapshot');
  const open = vi.spyOn(f.workspace, 'openSnapshot');
  const input = region();
  const thread = await f.service.createThread(input, 'human');
  expect(thread.observed).toEqual(input.observed);
  expect(verify).toHaveBeenCalledWith(await f.evidence.getRender(input.observed.renderId ?? ''), { signal: undefined });
  expect(open).toHaveBeenCalledWith('wc_one', input.observed.contentRevision, { requireSaved: true });
  expect(audit).not.toHaveBeenCalled();
  await f.service.createThread({ ...input, submissionId: undefined }, 'human');
  expect(audit).toHaveBeenCalledWith('wc_one', input.observed.contentRevision, { transient: true });
});

it('a paused node replay leaves the review writer available for a region comment', async () => {
  const inspect = f.evidence.inspectDom;
  let resume = () => {};
  const held = new Promise<void>(resolve => { resume = resolve; });
  let entered = () => {};
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.evidence.inspectDom = async input => { entered(); await held; return inspect(input); };
  const node = f.service.createThread(f.input, 'human');
  try {
    await started;
    const fast = f.service.createThread(region(), 'human');
    await expect(Promise.race([fast.then(thread => thread.target.kind), new Promise(resolve => setTimeout(resolve, 1000, 'blocked'))]))
      .resolves.toBe('region');
  } finally { resume(); await node; }
});

it('retries a concurrent or restarted browser submission once and cannot resurrect a deletion', async () => {
  const input = region();
  const restarted = createReviewService(f.workspace, { evidence: f.evidence });
  const [first, second] = await Promise.all([f.service.createThread(input, 'human', 'alice'), restarted.createThread(input, 'human', 'alice')]);
  expect(first).toEqual(second);
  await expect(restarted.createThread({ ...input, body: 'Different text' }, 'human', 'alice')).rejects.toMatchObject({ code: 'operation_conflict' });
  const other = await restarted.createThread(input, 'human', 'bob');
  expect(other.id).not.toBe(first.id);
  await f.service.deleteThread({ workingCopyId: input.workingCopyId, threadId: first.id, expectedThreadVersion: 1 }, 'human');
  await expect(restarted.createThread(input, 'human', 'alice')).rejects.toMatchObject({ code: 'submission_deleted' });
  expect((await f.service.listComments({ workingCopyId: input.workingCopyId })).threads.map(({ thread }) => thread.id))
    .toEqual([other.id]);
});

function timedRegion(time: number) {
  return { ...region(), submissionId: commentSubmissionId(randomUUID(), time) };
}

const rejectionOwner = 'test-reviewer';

async function sealRejection(input: CreateThreadInput) {
  if (!f.service.rejectSubmission) throw new Error('Comment rejection is unavailable');
  await expect(f.service.rejectSubmission(input, 'human', rejectionOwner, { code: submissionNotSaved }))
    .rejects.toMatchObject({ code: submissionNotSaved });
}

it('bounds the rejection journal and fences evicted keys across service restart', async () => {
  const now = Date.now();
  const oldest = timedRegion(now - 1000);
  const saved = await f.service.createThread(timedRegion(now - 1001), 'human', rejectionOwner);
  const latest = timedRegion(now);
  for (const input of [oldest, ...Array.from({ length: maxStoredRejections }, (_, i) => timedRegion(now - 999 + i)), latest]) {
    await sealRejection(input);
  }
  const directory = join(f.root, '.system/review/comment-submissions');
  expect(await readdir(directory)).toEqual(['rejections.json']);
  const journal = JSON.parse(await readFile(join(directory, 'rejections.json'), 'utf8'));
  expect(journal.entries).toHaveLength(maxStoredRejections);

  const restarted = createReviewService(f.workspace, { evidence: f.evidence });
  await expect(restarted.createThread(oldest, 'human', rejectionOwner)).rejects.toMatchObject({ code: submissionNotSaved });
  await expect(restarted.createThread({ ...oldest, body: 'Changed after eviction' }, 'human', rejectionOwner)).rejects.toMatchObject({ code: submissionNotSaved });
  await expect(restarted.createThread({ ...latest, body: 'Changed before eviction' }, 'human', rejectionOwner)).rejects.toMatchObject({ code: 'operation_conflict' });
  expect((await restarted.listComments({ workingCopyId: oldest.workingCopyId })).threads.map(({ thread }) => thread.id)).toEqual([saved.id]);
  await expect(restarted.createThread(timedRegion(Date.now()), 'human', rejectionOwner)).resolves.toMatchObject({ threadVersion: 1 });
});

it('keeps the expiry fence after clock rewind and still replays a saved receipt', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const old = timedRegion(now);
    const savedInput = timedRegion(now);
    const saved = await f.service.createThread(savedInput, 'human', rejectionOwner);
    await sealRejection(old);
    const later = now + 25 * 60 * 60 * 1000;
    clock.mockReturnValue(later);
    await sealRejection(timedRegion(later));
    clock.mockReturnValue(now);
    await expect(f.service.createThread(old, 'human', rejectionOwner)).rejects.toMatchObject({ code: submissionNotSaved });
    await expect(f.service.createThread(savedInput, 'human', rejectionOwner)).resolves.toEqual(saved);
  } finally { clock.mockRestore(); }
});

it('seals an age rejection before returning it and accepts a replacement after clock rewind', async () => {
  const now = Date.now();
  const input = timedRegion(now);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 49 * 60 * 60 * 1000);
  try {
    const rejection: unknown = await f.service.createThread(input, 'human', rejectionOwner).catch((error: unknown) => error);
    expect(rejection).toMatchObject({ code: submissionNotSaved, details: { nextSubmissionTime: now + 1 } });
    clock.mockReturnValue(now);
    const restarted = createReviewService(f.workspace, { evidence: f.evidence });
    await expect(restarted.createThread(input, 'human', rejectionOwner)).rejects.toMatchObject({ code: submissionNotSaved });
    const details = rejection instanceof Error && 'details' in rejection ? submissionRetryDetails(rejection.details) : undefined;
    if (!details) throw new Error('Missing replacement time');
    await expect(restarted.createThread(timedRegion(details.nextSubmissionTime), 'human', rejectionOwner))
      .resolves.toMatchObject({ threadVersion: 1 });
    expect((await restarted.listComments({ workingCopyId: input.workingCopyId })).threads).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

it('accepts a server-issued successor while the clock is behind the compacted cutoff', async () => {
  const now = Date.now();
  const future = now + 25 * 60 * 60 * 1000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(future);
  try {
    const old = timedRegion(future);
    await sealRejection(old);
    const later = now + 49 * 60 * 60 * 1000;
    clock.mockReturnValue(later);
    await sealRejection(timedRegion(later));
    clock.mockReturnValue(now);
    for (const input of [old, timedRegion(now)]) {
      await expect(f.service.createThread(input, 'human', rejectionOwner)).rejects.toMatchObject({
        code: submissionNotSaved, details: { nextSubmissionTime: future + 1 },
      });
    }
    await expect(f.service.createThread(timedRegion(future + 2), 'human', rejectionOwner)).rejects.toMatchObject({ code: submissionClockAhead, details: { serverTime: now, nextSubmissionTime: future + 1 } });
    const fresh = timedRegion(future + 1);
    await expect(f.service.createThread(fresh, 'human', rejectionOwner)).resolves.toMatchObject({ threadVersion: 1 });
    expect((await f.service.listComments({ workingCopyId: fresh.workingCopyId })).threads).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

it('isolates each owner’s clock quota and retires entries on a bounded server schedule', async () => {
  const now = Date.now();
  const skewed = now + 5 * 60_000;
  const distant = now + 90 * 24 * 60 * 60 * 1000;
  const secondOwner = 'another-reviewer';
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const filename = join(f.root, '.system/review/comment-submissions/rejections.json');
    const oldest = timedRegion(skewed);
    const refused = { code: submissionClockAhead, details: { retired: true } };
    for (const input of [oldest, ...Array.from({ length: 15 }, () => timedRegion(skewed))]) {
      await expect(f.service.createThread(input, 'human', rejectionOwner)).rejects.toMatchObject(refused);
    }
    await expect(f.service.createThread(timedRegion(skewed), 'human', rejectionOwner)).rejects.toMatchObject({ code: 'service_unavailable' });
    for (let attempt = 0; attempt <= maxStoredRejections; attempt++) {
      const verdict = await f.service.createThread(timedRegion(distant), 'human', rejectionOwner).catch((reason: unknown) => reason);
      expect(verdict).toMatchObject({
        code: submissionClockAhead, details: { serverTime: now },
      });
      expect(verdict).not.toMatchObject({ details: { retired: true } });
    }
    await expect(f.service.createThread(timedRegion(skewed), 'human', secondOwner)).rejects.toMatchObject(refused);
    const journal = await readFile(filename, 'utf8');
    expect(journal).not.toContain(String(distant));
    const saved = await f.service.createThread(timedRegion(now), 'human', rejectionOwner);
    const restarted = createReviewService(f.workspace, { evidence: f.evidence });
    clock.mockReturnValue(skewed);
    await expect(restarted.createThread(oldest, 'human', rejectionOwner)).rejects.toMatchObject(refused);

    clock.mockReturnValue(now + 24 * 60 * 60_000 + maxSubmissionClockLeadMs);
    const newer = Date.now() + 5 * 60_000;
    await expect(restarted.createThread(timedRegion(newer), 'human', rejectionOwner)).rejects.toMatchObject(refused);
    const compacted: unknown = JSON.parse(await readFile(filename, 'utf8'));
    expect(compacted).toMatchObject({ rejectThrough: skewed, ownedClockRejections: [{ submittedAt: newer }] });
    clock.mockReturnValue(skewed);
    await expect(restarted.createThread(oldest, 'human', rejectionOwner)).rejects.toMatchObject({ code: submissionNotSaved });
    expect((await restarted.listComments({ workingCopyId: oldest.workingCopyId })).threads.map(({ thread }) => thread.id)).toEqual([saved.id]);
  } finally { clock.mockRestore(); }
});

it('keeps legacy far-future refusals durable without charging them to the new quota', async () => {
  const now = Date.now();
  const future = now + 90 * 24 * 60 * 60 * 1000;
  const inputs = Array.from({ length: maxStoredRejections }, () => timedRegion(future));
  const first = inputs[0];
  if (!first) throw new Error('Missing legacy fixture');
  const entries = inputs.map(input => {
    const receipt = browserCreationReceipt(createThreadInputSchema.parse(input), 'human', rejectionOwner);
    if (!receipt) throw new Error('Missing legacy receipt');
    return { threadId: receipt.threadId, fingerprint: receipt.record.fingerprint, submittedAt: future };
  });
  const directory = join(f.root, '.system/review/comment-submissions');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'rejections.json'), JSON.stringify({
    rejectThrough: 0, legacyClosed: false, legacyMigrated: true, entries: [], clockRejections: entries,
  }));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 24 * 60 * 60 * 1000);
  try {
    const retired = { code: submissionClockAhead, details: { retired: true } };
    await expect(f.service.createThread(timedRegion(Date.now() + 5 * 60_000), 'human', 'another-reviewer')).rejects.toMatchObject(retired);
    clock.mockReturnValue(future);
    await expect(f.service.createThread(first, 'human', rejectionOwner)).rejects.toMatchObject(retired);
    expect((await f.service.listComments({ workingCopyId: first.workingCopyId })).threads).toEqual([]);
  } finally { clock.mockRestore(); }
});
