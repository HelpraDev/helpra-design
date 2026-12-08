import { DesignError } from '../contracts/design-error.js';
import { acquireSourceLock, sourceLockPath, sourceLockRecoveryPending } from './locks.js';
import { entryStat, resolveProjectPath } from './paths.js';
import { type BuildFiles, type ExistingFile, buildErrorMessage } from './component-screen-inputs.js';
import {
  commitScreenOutputJournal, prepareScreenOutputJournal, recoverScreenOutputs, replaceScreenOutput,
  guardScreenOutputReads, screenOutputRecoveryPending, stageScreenOutput, startScreenOutputJournal,
  verifyScreenOutputStages, type ScreenOutputEntry,
} from './component-screen-journal.js';
import {
  clearPendingScreenOutputProtection, readScreenOutputProtection, screenOutputProtectionExists, writeScreenOutputProtection,
  type ScreenOutputProtection,
} from './component-screen-protection.js';
import { readScreenFileVersion, screenConflict, type ScreenFileVersion } from './component-screen-versions.js';
import { sourceJournalPath } from './transactions.js';
import { requireLiveSourceView } from './source-view.js';

export interface OutputChange {
  path: string;
  before: ExistingFile | null;
  content: string;
}

interface OutputPlan {
  files: BuildFiles;
  changes: readonly OutputChange[];
  verifyInventory(): Promise<() => void>;
}

export async function prepareScreenPlanCheck(plan: Pick<OutputPlan, 'files' | 'verifyInventory'>,
  written?: ReadonlyMap<string, ScreenFileVersion>): Promise<() => void> {
  const verifyDirectories = await plan.verifyInventory();
  const verifyFiles = await plan.files.prepareVerification(written);
  return () => verifyFiles(verifyDirectories);
}

async function ensureNoEditorJournal(root: string): Promise<void> {
  const journal = await resolveProjectPath(root, sourceJournalPath, { internal: true });
  if (await entryStat(journal)) {
    throw new DesignError('source_conflict', 'An editor transaction requires recovery before building', { path: sourceJournalPath });
  }
}

export async function assertScreenOutputsReadable(root: string): Promise<void> {
  await ensureNoEditorJournal(root);
  await resolveProjectPath(root, sourceLockPath, { internal: true });
  if (await screenOutputRecoveryPending(root)) {
    throw new DesignError('source_conflict', 'An interrupted screen build requires recovery. Run build-screens without --check.');
  }
  await requireLiveSourceView(root);
}

async function clearReconciledOutputProtection(root: string, files: BuildFiles, protection: ScreenOutputProtection,
  overwritePreserved: boolean, installed: ReadonlyMap<string, ScreenFileVersion> = new Map()): Promise<void> {
  const paths = new Set(protection.paths);
  for (const file of protection.paths) {
    if (!files.hasOutput(file)) continue;
    const expected = installed.get(file) ?? await files.captureOutput(file);
    if (expected && readScreenFileVersion(root, file).version?.hash === expected.hash) paths.delete(file);
  }
  const protectAllOutputs = protection.protectAllOutputs && !overwritePreserved;
  if (paths.size !== protection.paths.size || protectAllOutputs !== protection.protectAllOutputs) {
    await writeScreenOutputProtection(root, { paths, protectAllOutputs });
  }
}

export async function writeScreenOutputs<T extends OutputPlan>(root: string, prepare: () => Promise<T>,
  { overwritePreserved = false } = {}): Promise<T> {
  await ensureNoEditorJournal(root);
  const lock = await resolveProjectPath(root, sourceLockPath, { internal: true });
  // Plans on clean projects are read-only. Leave invalid inputs and their project directory untouched.
  const interrupted = await screenOutputRecoveryPending(root) || await entryStat(lock) || await sourceLockRecoveryPending(root);
  const tentative = interrupted ? undefined : await prepare();
  if (tentative && !tentative.changes.length && !await entryStat(lock) && !await screenOutputProtectionExists(root)) {
    const verify = await prepareScreenPlanCheck(tentative);
    await assertScreenOutputsReadable(root);
    verify();
    return tentative;
  }
  const release = await acquireSourceLock(root);
  try {
    await ensureNoEditorJournal(root);
    // Rebuild the plan from restored bytes, even if the interrupted generation is already fully written.
    const recovered = await recoverScreenOutputs(root);
    await clearPendingScreenOutputProtection(root);
    await requireLiveSourceView(root);
    const protection = await readScreenOutputProtection(root);
    const plan = !recovered && tentative ? tentative : await prepare();
    if (!plan.changes.length) {
      (await prepareScreenPlanCheck(plan))();
      await clearReconciledOutputProtection(root, plan.files, protection, overwritePreserved);
      return plan;
    }
    if (!overwritePreserved && protection.protectAllOutputs) {
      throw new DesignError('source_conflict',
        'An older rollback marker left the protected paths unknown. Review generated outputs and confirm the rebuild with --overwrite-preserved.');
    }
    const blocked = !overwritePreserved && plan.changes.find(change => protection.paths.has(change.path));
    if (blocked) {
      throw screenConflict(
        'Recovery preserved an external output edit. Update its template to match, or explicitly replace it with --overwrite-preserved.',
        blocked.path,
      );
    }
    const installed = new Map<string, ScreenFileVersion>();
    await startScreenOutputJournal(root);
    try {
      const entries: ScreenOutputEntry[] = [];
      for (const [index, change] of plan.changes.entries()) {
        entries.push(await stageScreenOutput(root, index, change.path, change.content, change.before));
      }
      (await prepareScreenPlanCheck(plan))();
      await prepareScreenOutputJournal(root, entries);
      await verifyScreenOutputStages(root, entries);
      await guardScreenOutputReads(root);
      for (const entry of entries) await replaceScreenOutput(root, entry, version => { installed.set(entry.target, version); });
      const verify = await prepareScreenPlanCheck(plan, installed);
      await commitScreenOutputJournal(root, verify);
    } catch (error) {
      try { await recoverScreenOutputs(root, { installed }); }
      catch (recovery) { throw new Error(`${buildErrorMessage(error)}\nRecovery: ${buildErrorMessage(recovery)}`, { cause: recovery }); }
      throw error;
    }
    await recoverScreenOutputs(root);
    await clearReconciledOutputProtection(root, plan.files, protection, overwritePreserved, installed);
    return plan;
  } finally { await release(); }
}
