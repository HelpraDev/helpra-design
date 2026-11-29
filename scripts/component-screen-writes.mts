import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../src/contracts/design-error.js';
import { acquireSourceLock } from '../src/project/locks.js';
import { hashBytes, isMissing, resolveProjectPath } from '../src/project/paths.js';
import { type BuildFiles, type ExistingFile, buildErrorMessage, existingFile } from './component-screen-inputs.mjs';

export interface OutputChange {
  path: string;
  before: ExistingFile | null;
  content: string;
}

interface StagedOutput {
  change: OutputChange;
  replacement: string;
  backup: string | null;
}

async function ensureNoEditorJournal(root: string): Promise<void> {
  const file = '.system/local/source-journal.json';
  const journal = await resolveProjectPath(root, file, { internal: true });
  try { await lstat(journal); } catch (error) { if (isMissing(error)) return; throw error; }
  throw new DesignError('source_conflict', 'An editor transaction requires recovery before building', { path: file });
}

async function stageFile(target: string, content: string | Buffer, mode: number | undefined, cleanup: Set<string>): Promise<string> {
  const temporary = path.join(path.dirname(target), `.helpra-screen-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', mode ?? 0o666);
  cleanup.add(temporary);
  try {
    await handle.writeFile(content);
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } finally { await handle.close(); }
  return temporary;
}

async function restoreOutputs(root: string, applied: StagedOutput[], cleanup: Set<string>): Promise<string[]> {
  const failures: string[] = [];
  for (const { change, backup } of applied.reverse()) {
    try {
      const current = await existingFile(root, change.path);
      if (current?.hash !== hashBytes(change.content)) throw new Error('Output changed during rollback');
      const target = await resolveProjectPath(root, change.path);
      if (backup === null) await rm(target);
      else await rename(backup, target);
    } catch (error) {
      if (backup !== null) cleanup.delete(backup);
      failures.push(`${change.path}: ${buildErrorMessage(error)}${backup === null ? '' : ` (original saved at ${backup})`}`);
    }
  }
  return failures;
}

export async function writeScreenOutputs(files: BuildFiles, changes: readonly OutputChange[], verifyInventory: () => Promise<void>): Promise<void> {
  if (!changes.length) return;
  const release = await acquireSourceLock(files.root);
  const cleanup = new Set<string>();
  const staged: StagedOutput[] = [];
  const applied: StagedOutput[] = [];
  try {
    await ensureNoEditorJournal(files.root);
    for (const change of changes) {
      const target = await resolveProjectPath(files.root, change.path);
      const replacement = await stageFile(target, change.content, change.before?.mode, cleanup);
      const backup = change.before && await stageFile(target, change.before.bytes, change.before.mode, cleanup);
      staged.push({ change, replacement, backup });
    }
    await verifyInventory();
    await files.assertUnchanged();
    for (const output of staged) {
      const { change, replacement } = output;
      const current = await existingFile(files.root, change.path);
      if (current?.hash !== change.before?.hash || current?.mode !== change.before?.mode) {
        throw new DesignError('source_conflict', 'Output changed while writing. Run again.', { path: change.path });
      }
      await rename(replacement, await resolveProjectPath(files.root, change.path));
      applied.push(output);
    }
  } catch (error) {
    const failures = await restoreOutputs(files.root, applied, cleanup);
    if (failures.length) throw new Error(`${buildErrorMessage(error)}\nRollback failed:\n${failures.join('\n')}`, { cause: error });
    throw error;
  } finally {
    try {
      for (const file of cleanup) await rm(file, { force: true });
    } finally { await release(); }
  }
}
