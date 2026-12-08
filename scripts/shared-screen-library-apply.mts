import { randomUUID } from 'node:crypto';
import { constants, linkSync, renameSync, unlinkSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { hashSchema, relativePathSchema, revisionSchema } from '../src/contracts/common.js';
import { manifestSchema, type RevisionRecord } from '../src/contracts/project.js';
import { parseFile } from '../src/project/format.js';
import { acquireSourceLock } from '../src/project/locks.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectBytes, resolveProjectPath } from '../src/project/paths.js';
import { ensureRevisionSnapshot, historyPrefix, scanRevision } from '../src/project/revisions.js';
import { publishSourceView } from '../src/project/source-view.js';
import { buildErrorMessage, existingFile } from './component-screen-inputs.mjs';
import { baselinePath } from './shared-screen-library-data.mjs';
import { projectNames, type ProjectName, type ProjectSet } from './shared-screen-library-projects.mjs';
import { assertNoEditorWrite } from './shared-screen-library-snapshots.mjs';

export interface SourceChange { file: string; before: string | null; after: string | null }
export interface ApplyPlan {
  project: ProjectName;
  root: string;
  candidate: string;
  before: RevisionRecord;
  after: RevisionRecord;
  changes: SourceChange[];
  verifySource(): Promise<void>;
}

interface LibraryCommit { root: string; baselineBefore: string; baselineContent: string; projectSet?: string; verify(): Promise<void> }
const journalPath = 'apply-journal.json';
const journalSchema = z.strictObject({
  schemaVersion: z.literal(1), baselineBefore: hashSchema, baselineAfter: hashSchema, projectSet: hashSchema.optional(),
  projects: z.array(z.strictObject({
    project: z.enum(projectNames), beforeRevision: revisionSchema,
    changes: z.array(z.strictObject({ file: relativePathSchema, before: hashSchema.nullable(), after: hashSchema.nullable(), mode: z.number().int().min(0).max(0o777).nullable() })),
  })),
});
type Journal = z.infer<typeof journalSchema>;
type Target = { project: ProjectName; root: string };

async function readJournal(sharedRoot: string): Promise<Journal | undefined> {
  try {
    return journalSchema.parse(JSON.parse((await readProjectBytes(sharedRoot, journalPath)).toString('utf8')));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function assertNoApplyJournal(sharedRoot: string): Promise<void> {
  if (await readJournal(sharedRoot)) throw new Error('An interrupted library apply requires `recover` before synchronization.');
}

export async function sourceRevision(root: string): Promise<RevisionRecord> {
  return scanRevision(root, await parseFile(root, 'design.manifest.json', manifestSchema));
}

export function changedSources(before: RevisionRecord, after: RevisionRecord, paths: Iterable<string>): SourceChange[] {
  const original = new Map(before.files.map(file => [file.path, file.hash]));
  const next = new Map(after.files.map(file => [file.path, file.hash]));
  const changes: SourceChange[] = [];
  for (const file of new Set(paths)) {
    const oldHash = original.get(file) ?? null;
    const newHash = next.get(file) ?? null;
    if (oldHash !== newHash) changes.push({ file, before: oldHash, after: newHash });
  }
  return changes;
}

function conflict(plan: Target, file: string): Error {
  return new Error(`Source conflict for ${plan.project}/${file}. The working copy changed during synchronization.`);
}

// Copy beside the live target so the final move is atomic even with a separately mounted project.
async function replace(plan: Target, change: SourceChange, from: string | null, expected: string | null, installed?: () => void, mode?: number): Promise<void> {
  const target = await resolveProjectPath(plan.root, change.file);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    if (from) {
      await copyFile(from, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      // Windows requires write access on the handle used to flush the copy.
      const windows = process.platform === 'win32';
      const copiedMode = windows ? (await stat(temporary)).mode & 0o777 : undefined;
      if (copiedMode !== undefined && (copiedMode & 0o200) === 0) await chmod(temporary, copiedMode | 0o200);
      const handle = await open(temporary, windows ? 'r+' : 'r');
      try {
        const finalMode = mode ?? copiedMode;
        if (finalMode !== undefined) await handle.chmod(finalMode);
        await handle.sync();
      } finally { await handle.close(); }
    }
    if (((await existingFile(plan.root, change.file))?.hash ?? null) !== expected) throw conflict(plan, change.file);
    if (from && expected === null) linkSync(temporary, target);
    else if (from) renameSync(temporary, target);
    else unlinkSync(target);
    installed?.();
  } finally {
    if (from) await rm(temporary, { force: true });
  }
}

interface Backup { plan: ApplyPlan; change: SourceChange; file: string | null; mode: number | null }

async function makeBackups(plans: readonly ApplyPlan[], directory: string): Promise<Backup[]> {
  const backups: Backup[] = [];
  for (const plan of plans) {
    for (const change of plan.changes) {
      const source = await existingFile(plan.root, change.file);
      if ((source?.hash ?? null) !== change.before) throw conflict(plan, change.file);
      let file: string | null = null;
      if (source) {
        file = path.join(directory, plan.project, change.file);
        await mkdir(path.dirname(file), { recursive: true });
        await copyFile(path.join(plan.root, change.file), file, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        if ((await existingFile(directory, `${plan.project}/${change.file}`))?.hash !== change.before) throw conflict(plan, change.file);
      }
      backups.push({ plan, change, file, mode: source?.mode ?? null });
    }
  }
  return backups;
}

async function rollback(attempted: Backup[]): Promise<string[]> {
  const failures: string[] = [];
  for (const { plan, change, file } of attempted.reverse()) {
    try {
      const current = (await existingFile(plan.root, change.file))?.hash ?? null;
      if (current !== change.before) await replace(plan, change, file, change.after);
    } catch (error) {
      failures.push(`${plan.project}/${change.file} (${plan.before.contentRevision}): ${buildErrorMessage(error)}`);
    }
  }
  return failures;
}

export async function applySharedLibrary(
  plans: readonly ApplyPlan[], backupDir: string, commit: LibraryCommit,
): Promise<void> {
  const releases: (() => Promise<void>)[] = [];
  const attempted: Backup[] = [];
  const pinned: ApplyPlan[] = [];
  const changed = plans.filter(plan => plan.changes.length > 0);
  const cleanupFailures: string[] = [];
  let failure: Error | undefined;
  let journalCreated = false;
  try {
    for (const plan of plans) releases.push(await acquireSourceLock(plan.root));
    await assertNoApplyJournal(commit.root);
    for (const plan of plans) {
      await assertNoEditorWrite(plan.root, true);
      await plan.verifySource();
    }
    const backups = await makeBackups(changed, backupDir);
    for (const plan of changed) await ensureRevisionSnapshot(plan.root, plan.before, { provenance: 'rollback' });
    await commit.verify();
    const journal: Journal = {
      schemaVersion: 1, baselineBefore: commit.baselineBefore, baselineAfter: hashBytes(commit.baselineContent),
      projectSet: commit.projectSet,
      projects: changed.map(plan => ({
        project: plan.project, beforeRevision: plan.before.contentRevision,
        changes: backups.filter(backup => backup.plan === plan).map(({ change, mode }) => ({ ...change, mode })),
      })),
    };
    if (journal.baselineBefore === journal.baselineAfter) throw new Error('Generated changes must have a distinct library projection baseline');
    await atomicProjectWrite(commit.root, journalPath, jsonText(journal));
    journalCreated = true;
    for (const plan of changed) {
      pinned.push(plan);
      await publishSourceView(plan.root, plan.before.contentRevision);
    }
    for (const backup of backups) {
      const { plan, change } = backup;
      await replace(plan, change, change.after ? path.join(plan.candidate, change.file) : null, change.before, () => attempted.push(backup));
    }
    for (const plan of plans) {
      const live = await sourceRevision(plan.root);
      if (live.contentRevision !== plan.after.contentRevision) throw conflict(plan, 'source revision');
      if (plan.changes.length) await ensureRevisionSnapshot(plan.root, live, { provenance: 'rollback' });
    }
    await commit.verify();
    await atomicProjectWrite(commit.root, baselinePath, commit.baselineContent);
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    cleanupFailures.push(...await rollback(attempted));
  } finally {
    if (!cleanupFailures.length) {
      for (const plan of pinned) {
        try { await publishSourceView(plan.root); } catch (error) { cleanupFailures.push(`${plan.project} read view: ${buildErrorMessage(error)}`); }
      }
    }
    if (journalCreated && !cleanupFailures.length) {
      try { await rm(path.join(commit.root, journalPath)); } catch (error) { cleanupFailures.push(`Apply journal: ${buildErrorMessage(error)}`); }
    }
    for (const release of releases.reverse()) {
      try { await release(); } catch (error) { cleanupFailures.push(`Source lock: ${buildErrorMessage(error)}`); }
    }
  }
  if (cleanupFailures.length) {
    throw new Error([failure ? buildErrorMessage(failure) : 'Source was applied', ...cleanupFailures, 'Run `recover` if the apply journal remains.'].join('\n'), { cause: failure });
  }
  if (failure) throw failure;
}

function journalTargets(journal: Journal, set: ProjectSet): Map<ProjectName, string> {
  const roots = new Map(set.projects.map(({ project, root }) => [project, root]));
  const names = new Set(journal.projects.map(entry => entry.project));
  const sameSet = journal.projectSet === undefined ? set.layout === 'migration' : journal.projectSet === set.identity;
  if (!sameSet || names.size !== journal.projects.length || [...names].some(project => !roots.has(project))) {
    throw new Error('The interrupted apply belongs to a different project set. Restore the original project directories and mapping before recovery.');
  }
  return roots;
}

export async function recoverApply(sharedRoot: string, set: ProjectSet, verify: () => Promise<void>): Promise<boolean> {
  const startingJournal = await readJournal(sharedRoot);
  if (!startingJournal) return false;
  journalTargets(startingJournal, set);
  const releases: (() => Promise<void>)[] = [];
  try {
    for (const { root } of set.projects) releases.push(await acquireSourceLock(root));
    const journal = await readJournal(sharedRoot);
    if (!journal) return false;
    const roots = journalTargets(journal, set);
    const currentBaseline = hashBytes(await readProjectBytes(sharedRoot, baselinePath));
    const committed = currentBaseline === journal.baselineAfter;
    if (!committed && currentBaseline !== journal.baselineBefore) throw new Error('Baseline differs from both sides of the interrupted apply. Preserve the journal and reconcile the baseline.');
    const restore: { target: Target; change: Journal['projects'][number]['changes'][number]; from: string | null }[] = [];
    const targets: Target[] = [];
    for (const entry of journal.projects) {
      const root = roots.get(entry.project);
      if (!root) throw new Error(`Missing project directory for ${entry.project}`);
      const target = { project: entry.project, root };
      targets.push(target);
      await assertNoEditorWrite(target.root, true);
      for (const change of entry.changes) {
        const current = (await existingFile(target.root, change.file))?.hash ?? null;
        if (current === (committed ? change.after : change.before)) continue;
        if (committed || current !== change.after) throw conflict(target, change.file);
        const snapshotFile = `${historyPrefix(entry.beforeRevision)}/files/${change.file}`;
        const from = change.before === null ? null : await resolveProjectPath(target.root, snapshotFile, { internal: true });
        if (from && hashBytes(await readProjectBytes(target.root, snapshotFile, true)) !== change.before) throw conflict(target, snapshotFile);
        restore.push({ target, change, from });
      }
    }
    await verify();
    if (currentBaseline !== hashBytes(await readProjectBytes(sharedRoot, baselinePath))) throw new Error('The baseline changed while preparing recovery. Run again.');
    for (const { target, change, from } of restore) await replace(target, change, from, change.after, undefined, change.mode ?? undefined);
    for (const { root } of targets) await publishSourceView(root);
    await rm(path.join(sharedRoot, journalPath));
    return true;
  } finally {
    const released = await Promise.allSettled(releases.reverse().map(release => release()));
    const failures = released.flatMap(result => result.status === 'rejected' ? [buildErrorMessage(result.reason)] : []);
    if (failures.length) throw new Error(`Cannot release source locks: ${failures.join(', ')}`);
  }
}
