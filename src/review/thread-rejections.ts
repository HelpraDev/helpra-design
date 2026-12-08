import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { drawingRecaptureRequired, maxSubmissionClockLeadMs, rejectedSubmissionMessage, submissionClockAhead, submissionNotSaved, submissionRejectionReasonSchema, type SubmissionRejection } from '../contracts/comment-submission.js';
import type { ReviewStore } from './storage.js';

export const maxStoredRejections = 128;
const maxClockRejectionsPerOwner = 16;
const submissionLifetimeMs = 24 * 60 * 60 * 1000;
const clockRejectionLifetimeMs = submissionLifetimeMs + maxSubmissionClockLeadMs;
const clockSkewMs = 2 * 60 * 1000;
const filename = 'rejections.json';
const legacyMarker = /^thread_submission_[a-f0-9]{64}\.unwritten\.json$/;
const timeSchema = z.number().int().nonnegative();
const submissionSchema = z.strictObject({
  threadId: z.string().regex(/^thread_submission_[a-f0-9]{64}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  submittedAt: timeSchema,
});
const entrySchema = submissionSchema.extend({
  code: z.enum([submissionNotSaved, drawingRecaptureRequired]),
  reason: submissionRejectionReasonSchema.optional(),
  submittedAt: timeSchema.nullable(),
});
const ownedClockRejectionSchema = submissionSchema.extend({
  owner: z.string().regex(/^[a-f0-9]{64}$/),
  retiredAt: timeSchema,
});
const journalSchema = z.strictObject({
  rejectThrough: timeSchema,
  legacyClosed: z.boolean(),
  legacyMigrated: z.literal(true).optional(),
  entries: z.array(entrySchema).max(maxStoredRejections),
  clockRejections: z.array(submissionSchema).max(maxStoredRejections).default([]),
  ownedClockRejections: z.array(ownedClockRejectionSchema).max(maxStoredRejections).default([]),
});
type Journal = z.infer<typeof journalSchema>;
interface Submission {
  directory: string;
  threadId: string;
  owner: string;
  legacyQuotaOwners: readonly string[];
  submittedAt: number | null;
  record: { fingerprint: string };
}

export type SubmissionReadMode = 'probe' | 'confirm' | 'leased' | 'retireClock';
export class SubmissionJournalNeedsLease extends Error {}

async function readJournal(store: ReviewStore, workingCopyId: string, directory: string): Promise<Journal> {
  const raw = await store.optional(workingCopyId, directory, filename);
  if (raw === undefined) return { rejectThrough: 0, legacyClosed: false, entries: [], clockRejections: [], ownedClockRejections: [] };
  const journal = journalSchema.safeParse(raw);
  if (!journal.success) throw new DesignError('service_unavailable', 'Comment rejection journal is invalid');
  return journal.data;
}

function writeJournal(store: ReviewStore, workingCopyId: string, directory: string, journal: Journal) {
  return store.write(workingCopyId, directory, filename, JSON.stringify(journal));
}

async function migrateLegacyMarkers(store: ReviewStore, workingCopyId: string, directory: string, journal: Journal) {
  const oldFiles = (await store.names(workingCopyId, directory)).filter(name => legacyMarker.test(name));
  if (oldFiles.length) {
    // Seal legacy keys before deleting their files. An interrupted cleanup resumes on the next access.
    journal.legacyClosed = true;
    await writeJournal(store, workingCopyId, directory, journal);
    for (const name of oldFiles) await store.remove(workingCopyId, directory, name);
  }
  journal.legacyMigrated = true;
  await writeJournal(store, workingCopyId, directory, journal);
}

function rejectionError({ code, reason }: SubmissionRejection, journal: Journal): DesignError {
  const details = {
    ...(journal.rejectThrough && { nextSubmissionTime: journal.rejectThrough + 1 }),
    ...(reason && { reason }),
  };
  return new DesignError(code, rejectedSubmissionMessage[code], journal.rejectThrough || reason ? details : undefined);
}

function rejectClock(journal: Journal, now: number, retired: boolean): never {
  throw new DesignError(submissionClockAhead, 'Comment submission timestamp is ahead of the server clock', {
    serverTime: now,
    ...(journal.rejectThrough && { nextSubmissionTime: journal.rejectThrough + 1 }),
    ...(retired && { retired: true }),
  });
}

async function pruneClockRejections(store: ReviewStore, workingCopyId: string, directory: string, journal: Journal, now: number) {
  const count = journal.clockRejections.length + journal.ownedClockRejections.length;
  if (!count) return;
  const horizon = now - submissionLifetimeMs;
  // Legacy markers have no server receipt time. Preserve their safety without charging them to the new quota.
  for (const retired of journal.clockRejections) {
    if (retired.submittedAt <= horizon) {
      journal.rejectThrough = Math.max(journal.rejectThrough, retired.submittedAt);
    }
  }
  for (const retired of journal.ownedClockRejections) {
    if (retired.retiredAt <= now - clockRejectionLifetimeMs && retired.submittedAt <= horizon) {
      journal.rejectThrough = Math.max(journal.rejectThrough, retired.submittedAt);
    }
  }
  journal.clockRejections = journal.clockRejections.filter(retired => retired.submittedAt > journal.rejectThrough);
  journal.ownedClockRejections = journal.ownedClockRejections.filter(retired => retired.submittedAt > journal.rejectThrough);
  if (journal.clockRejections.length + journal.ownedClockRejections.length !== count) {
    await writeJournal(store, workingCopyId, directory, journal);
  }
}

async function retireClockKey(store: ReviewStore, workingCopyId: string, directory: string, journal: Journal,
  entry: z.infer<typeof ownedClockRejectionSchema>, legacyQuotaOwners: readonly string[]): Promise<never> {
  const { retiredAt, owner, submittedAt } = entry;
  if (submittedAt > retiredAt + maxSubmissionClockLeadMs) rejectClock(journal, retiredAt, false);
  const owned = journal.ownedClockRejections.filter(retired => retired.owner === owner || legacyQuotaOwners.includes(retired.owner));
  if (owned.length >= maxClockRejectionsPerOwner || journal.ownedClockRejections.length >= maxStoredRejections) {
    throw new DesignError('service_unavailable', 'Comment clock rejection journal is full');
  }
  journal.ownedClockRejections.push(entry);
  await writeJournal(store, workingCopyId, directory, journal);
  rejectClock(journal, retiredAt, true);
}

export async function checkSubmissionRejection(store: ReviewStore, workingCopyId: string, submission: Submission, mode: SubmissionReadMode): Promise<void> {
  const { directory, threadId, owner, legacyQuotaOwners, submittedAt, record } = submission;
  const leased = mode === 'leased' || mode === 'retireClock';
  const journal = await readJournal(store, workingCopyId, directory);
  if (!journal.legacyMigrated) {
    if (mode === 'confirm') throw new SubmissionJournalNeedsLease();
    if (leased) await migrateLegacyMarkers(store, workingCopyId, directory, journal);
    else if (submittedAt === null && await store.optional(workingCopyId, directory, `${threadId}.unwritten.json`)) {
      throw rejectionError({ code: submissionNotSaved }, journal);
    }
  }
  const now = Date.now();
  if (leased) await pruneClockRejections(store, workingCopyId, directory, journal, now);
  const rejected = journal.entries.find(entry => entry.threadId === threadId);
  if (rejected) {
    if (rejected.fingerprint !== record.fingerprint) throw new DesignError('operation_conflict', 'Comment submission already has another source');
    throw rejectionError(rejected, journal);
  }
  if (submittedAt === null) {
    if (journal.legacyClosed) throw rejectionError({ code: submissionNotSaved }, journal);
    return;
  }
  if (submittedAt <= journal.rejectThrough) throw rejectionError({ code: submissionNotSaved }, journal);
  const retired = journal.ownedClockRejections.find(entry => entry.threadId === threadId) ??
    journal.clockRejections.find(entry => entry.threadId === threadId);
  if (retired) {
    if (retired.fingerprint !== record.fingerprint) throw new DesignError('operation_conflict', 'Comment submission already has another source');
    rejectClock(journal, now, true);
  }
  if (submittedAt <= now - submissionLifetimeMs) {
    if (!leased) throw new SubmissionJournalNeedsLease();
    // An authoritative rejection must survive the wall clock moving backwards.
    journal.rejectThrough = submittedAt;
    await writeJournal(store, workingCopyId, directory, journal);
    throw rejectionError({ code: submissionNotSaved }, journal);
  }
  // After a rewind, allow the immediate successor of the durable cutoff even
  // while it is ahead of the wall clock. Other future keys keep the skew limit.
  if (mode === 'retireClock' || submittedAt > Math.max(now + clockSkewMs, journal.rejectThrough + 1)) {
    if (!leased) rejectClock(journal, now, false);
    await retireClockKey(store, workingCopyId, directory, journal, { ...record, threadId, owner, submittedAt, retiredAt: now }, legacyQuotaOwners);
  }
}

/** Called under the review writer lease after confirming there is no committed receipt. */
export async function recordSubmissionRejection(store: ReviewStore, workingCopyId: string, submission: Submission, rejection: SubmissionRejection) {
  const { directory, threadId, submittedAt, record } = submission;
  const journal = await readJournal(store, workingCopyId, directory);
  const entries = [...journal.entries, { ...record, threadId, submittedAt, ...rejection }];
  const horizon = Date.now() - submissionLifetimeMs;
  for (const entry of entries) {
    if (entry.submittedAt !== null && entry.submittedAt <= horizon) {
      journal.rejectThrough = Math.max(journal.rejectThrough, entry.submittedAt);
    }
  }
  const admissible = (entry: z.infer<typeof entrySchema>) => entry.submittedAt === null ? !journal.legacyClosed : entry.submittedAt > journal.rejectThrough;
  const kept = entries.filter(admissible);
  for (const dropped of kept.slice(0, Math.max(0, kept.length - maxStoredRejections))) {
    if (dropped.submittedAt === null) journal.legacyClosed = true;
    else journal.rejectThrough = Math.max(journal.rejectThrough, dropped.submittedAt);
  }
  journal.entries = kept.filter(admissible);
  await writeJournal(store, workingCopyId, directory, journal);
  return rejectionError(rejection, journal);
}
