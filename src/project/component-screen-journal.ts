import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { hashSchema } from '../contracts/common.js';
import { DesignError } from '../contracts/design-error.js';
import { inspectScreenPath, readScreenFileVersion, screenConflict, statVersion, type ScreenFileVersion } from './component-screen-versions.js';
import { preserveScreenOutputs, preservedScreenOutputsSchema, screenOutputPathSchema } from './component-screen-protection.js';
import { entryStat, hashBytes, isMissing, readProjectBytes, resolveProjectPath, syncDirectory } from './paths.js';
import { newSourceView, sourceViewPath } from './source-view.js';

const transaction = '.system/local/screen-build';
const local = { internal: true } as const;
const artifactPath = (name: string) => `${transaction}/${name}`;
const journalName = 'journal.json';
const pendingName = 'journal.pending';
const commitName = 'committed';
const rollbackName = 'rolled_back';
const rollbackPendingName = 'rollback.pending';
const viewName = 'view.pending';
const stagingName = /^stage-\d+$/u;
const backupName = /^backup-\d+$/u;

const versionSchema = z.strictObject({ hash: hashSchema, mode: z.number().int().min(0).max(0o777) });
const originalVersionSchema = versionSchema.extend({ identity: z.string() });
const inodeNumber = z.string().regex(/^\d+$/u);
const legacyEntrySchema = z.strictObject({
  target: screenOutputPathSchema,
  before: originalVersionSchema.partial({ identity: true }).nullable(),
  after: versionSchema,
  staging: z.string(),
  backup: z.string().nullable(),
});
const entrySchema = legacyEntrySchema.extend({
  before: originalVersionSchema.nullable(),
  stageIdentity: z.strictObject({ dev: inodeNumber, ino: inodeNumber }),
  stageMtimeNs: z.string().regex(/^-?\d+$/u),
});
const journalSchema = z.discriminatedUnion('schemaVersion', [
  z.strictObject({ schemaVersion: z.literal(1), entries: z.array(legacyEntrySchema).min(1) }),
  z.strictObject({ schemaVersion: z.literal(2), entries: z.array(entrySchema).min(1) }),
]).refine(({ entries }) =>
  new Set(entries.map(entry => entry.target.normalize('NFC').toLowerCase())).size === entries.length &&
  entries.every((entry, index) => entry.staging === `stage-${index}` && entry.backup === (entry.before ? `backup-${index}` : null)),
);

export type ScreenOutputEntry = z.infer<typeof entrySchema>;
type LegacyEntry = z.infer<typeof legacyEntrySchema>;

function inodeIdentity(stat: BigIntStats): ScreenOutputEntry['stageIdentity'] {
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function isStageInode(stat: BigIntStats | undefined | null, entry: ScreenOutputEntry): boolean {
  return Boolean(stat && stat.dev.toString() === entry.stageIdentity.dev && stat.ino.toString() === entry.stageIdentity.ino);
}

async function transactionDirectory(root: string): Promise<string | undefined> {
  const directory = await resolveProjectPath(root, transaction, local);
  const info = await entryStat(directory);
  if (!info) return;
  if (!info.isDirectory()) throw screenConflict('Expected a screen build journal directory', transaction);
  return directory;
}

export async function screenOutputRecoveryPending(root: string): Promise<boolean> {
  return Boolean(await transactionDirectory(root));
}

function outputVersion(file: { hash: string; mode: number } | null, expected: { hash: string; mode: number } | null): boolean {
  return file?.hash === expected?.hash && file?.mode === expected?.mode;
}

function requireOutputVersion(root: string, file: string, expected: ScreenOutputEntry['before']) {
  const target = readScreenFileVersion(root, file);
  if (!outputVersion(target.version, expected) || target.version?.identity !== expected?.identity) {
    throw screenConflict('Output changed while building. Run again.', file);
  }
  return target;
}

export async function startScreenOutputJournal(root: string): Promise<void> {
  const directory = await resolveProjectPath(root, transaction, { ...local, createParents: true });
  await mkdir(directory, { mode: 0o700 });
  const localDirectory = path.dirname(directory);
  // Acquiring the first source lock can also create both parent directories.
  await syncDirectory(localDirectory);
  await syncDirectory(path.dirname(localDirectory));
  await syncDirectory(root);
}

async function writeArtifact(root: string, name: string, bytes: string | Buffer, mode?: number): Promise<BigIntStats> {
  const filename = await resolveProjectPath(root, artifactPath(name), local);
  const handle = await open(filename, 'wx', mode ?? 0o666);
  try {
    await handle.writeFile(bytes);
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
    return await handle.stat({ bigint: true });
  } finally { await handle.close(); }
}

export async function stageScreenOutput(root: string, index: number, target: string, content: string,
  before: (NonNullable<ScreenOutputEntry['before']> & { bytes: Buffer }) | null): Promise<ScreenOutputEntry> {
  const staging = `stage-${index}`;
  const backup = before ? `backup-${index}` : null;
  const staged = await writeArtifact(root, staging, content, before?.mode);
  if (before && backup) await writeArtifact(root, backup, before.bytes, before.mode);
  return {
    target,
    before: before && { hash: before.hash, mode: before.mode, identity: before.identity },
    after: { hash: hashBytes(content), mode: Number(staged.mode & 0o777n) },
    stageIdentity: inodeIdentity(staged),
    stageMtimeNs: staged.mtimeNs.toString(),
    staging,
    backup,
  };
}

async function artifactFile(root: string, name: string): Promise<string> {
  const filename = await resolveProjectPath(root, artifactPath(name), local);
  if (!(await entryStat(filename))?.isFile()) throw screenConflict('Expected an ordinary screen build artifact', artifactPath(name));
  return filename;
}

export async function prepareScreenOutputJournal(root: string, entries: ScreenOutputEntry[]): Promise<void> {
  const journal = journalSchema.parse({ schemaVersion: 2, entries });
  await writeArtifact(root, pendingName, JSON.stringify(journal), 0o600);
  const filename = await resolveProjectPath(root, artifactPath(journalName), local);
  await rename(await artifactFile(root, pendingName), filename);
  await syncDirectory(path.dirname(filename));
}

export async function commitScreenOutputJournal(root: string, verify?: () => void): Promise<void> {
  const filename = await resolveProjectPath(root, artifactPath(commitName), local);
  verify?.();
  const fd = openSync(filename, 'wx', 0o600);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  await syncDirectory(path.dirname(filename));
}

async function recordRollback(root: string, preservedExternalOutputs: string[]): Promise<void> {
  const filename = await resolveProjectPath(root, artifactPath(rollbackName), local);
  const pending = await resolveProjectPath(root, artifactPath(rollbackPendingName), local);
  if (await entryStat(pending)) await removeArtifact(root, rollbackPendingName);
  await writeArtifact(root, rollbackPendingName, JSON.stringify({ schemaVersion: 1, preservedExternalOutputs }), 0o600);
  await rename(await artifactFile(root, rollbackPendingName), filename);
  await syncDirectory(path.dirname(filename));
}

async function switchScreenOutputView(root: string, pending: boolean): Promise<void> {
  const filename = await resolveProjectPath(root, sourceViewPath, local);
  const temporary = await resolveProjectPath(root, artifactPath(viewName), local);
  if (await entryStat(temporary)) await removeArtifact(root, viewName);
  await writeArtifact(root, viewName, newSourceView({ pending }), 0o600);
  await rename(await artifactFile(root, viewName), filename);
  await syncDirectory(path.dirname(filename));
}

export async function guardScreenOutputReads(root: string): Promise<void> {
  await switchScreenOutputView(root, true);
}

export async function replaceScreenOutput(root: string, entry: ScreenOutputEntry, installed?: (version: ScreenFileVersion) => void): Promise<void> {
  await verifyArtifact(root, entry.staging, entry.after, entry, (staging, assertArtifact, fd) => {
    const destination = requireOutputVersion(root, entry.target, entry.before);
    assertArtifact();
    if (!destinationUnchanged(root, entry.target, destination.version)) {
      throw screenConflict('Output changed while building. Run again.', entry.target);
    }
    renameSync(staging, destination.filename);
    const current = fstatSync(fd, { bigint: true });
    if (current.mtimeNs.toString() !== entry.stageMtimeNs || Number(current.mode & 0o777n) !== entry.after.mode) {
      throw screenConflict('Output changed while building. Run again.', entry.target);
    }
    installed?.({ ...entry.after, identity: statVersion(current) });
    return destination.filename;
  });
}

export async function verifyScreenOutputStages(root: string, entries: readonly ScreenOutputEntry[]): Promise<void> {
  for (const entry of entries) await verifyArtifact(root, entry.staging, entry.after, entry);
}

function destinationUnchanged(root: string, target: string, expected: ScreenFileVersion | null): boolean {
  const { stat } = inspectScreenPath(root, target);
  return (stat ? statVersion(stat) : undefined) === expected?.identity;
}

async function verifyArtifact(root: string, name: string, expected: ScreenOutputEntry['after'], stage?: ScreenOutputEntry,
  apply?: (artifact: string, assertUnchanged: () => void, fd: number) => string | undefined): Promise<void> {
  const relative = artifactPath(name);
  const artifact = await artifactFile(root, name);
  const handle = await open(artifact, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let filename: string | undefined;
  try {
    const verified = await handle.stat({ bigint: true });
    const identity = statVersion(verified);
    const invalid = () => screenConflict('Screen build artifact does not match the journal', relative);
    if (!verified.isFile() || verified.size > 64n * 1024n * 1024n || Number(verified.mode & 0o777n) !== expected.mode ||
        stage && (!isStageInode(verified, stage) || verified.mtimeNs.toString() !== stage.stageMtimeNs) ||
        hashBytes(await handle.readFile()) !== expected.hash) throw invalid();
    const assertArtifact = () => {
      const current = inspectScreenPath(root, relative, local).stat;
      if (!current || statVersion(current) !== identity) throw invalid();
    };
    assertArtifact();
    filename = apply?.(artifact, assertArtifact, handle.fd);
  } finally { await handle.close(); }
  if (!filename) return;
  await syncDirectory(path.dirname(filename));
  await syncDirectory(await resolveProjectPath(root, transaction, local));
}

async function removeArtifact(root: string, name: string): Promise<void> {
  await rm(await artifactFile(root, name));
}

function rollbackTarget(root: string, directory: string, entry: ScreenOutputEntry, installed?: ScreenFileVersion) {
  try {
    const { stat } = inspectScreenPath(root, entry.target);
    // Matching generated bytes are not evidence that this transaction replaced the file.
    if (!stat?.isFile() || !isStageInode(stat, entry) || stat.mtimeNs.toString() !== entry.stageMtimeNs ||
        Number(stat.mode & 0o777n) !== entry.after.mode || installed && statVersion(stat) !== installed.identity) return;
    const stage = lstatSync(path.join(directory, entry.staging), { bigint: true, throwIfNoEntry: false });
    if (isStageInode(stage, entry)) return;
    const target = readScreenFileVersion(root, entry.target);
    if (target.version?.identity === statVersion(stat) && outputVersion(target.version, entry.after)) return target;
  } catch (error) {
    // An external replacement or concurrent edit can prevent us from proving ownership.
    if (isMissing(error) || error instanceof DesignError && error.code === 'source_conflict') return;
    throw error;
  }
}

async function rollbackOutputs(root: string, directory: string, entries: readonly ScreenOutputEntry[],
  installed?: ReadonlyMap<string, ScreenFileVersion>): Promise<void> {
  for (const entry of [...entries].reverse()) {
    const version = installed?.get(entry.target);
    const target = rollbackTarget(root, directory, entry, version);
    if (!target) continue;
    if (entry.backup && entry.before) {
      await verifyArtifact(root, entry.backup, entry.before, undefined, (backup, assertArtifact) => {
        assertArtifact();
        const destination = rollbackTarget(root, directory, entry, version);
        if (!destination) return;
        renameSync(backup, destination.filename);
        return destination.filename;
      });
    } else {
      unlinkSync(target.filename);
      await syncDirectory(path.dirname(target.filename));
    }
  }
}

function matchesOriginalOutput(root: string, entry: LegacyEntry): boolean {
  try {
    return outputVersion(readScreenFileVersion(root, entry.target).version, entry.before);
  } catch (error) {
    if (error instanceof DesignError && error.code === 'source_conflict' ||
        error instanceof Error && 'code' in error && ['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) return false;
    throw error;
  }
}

async function verifyUntouchedLegacyJournal(root: string, entries: readonly LegacyEntry[]): Promise<void> {
  const instructions = 'The older screen build journal needs manual recovery. Back up the project including .system/local/screen-build. ' +
    'Compare the outputs with their backups, or recover on a copy using the previous version of the CLI.';
  for (const entry of entries) {
    try {
      if (!matchesOriginalOutput(root, entry)) throw screenConflict('The original output differs from the current file.', entry.target);
      await verifyArtifact(root, entry.staging, entry.after);
      if (entry.backup && entry.before) await verifyArtifact(root, entry.backup, entry.before);
    } catch (error) {
      throw new DesignError('source_conflict', instructions, { path: entry.target, cause: String(error) });
    }
  }
  for (const entry of entries) {
    if (!matchesOriginalOutput(root, entry)) throw screenConflict(instructions, entry.target);
  }
}

async function completeRollback(root: string, directory: string, hasJournal: boolean, completed: boolean,
  installed?: ReadonlyMap<string, ScreenFileVersion>): Promise<readonly string[] | null> {
  const marker = completed ? (await readProjectBytes(root, artifactPath(rollbackName), true)).toString('utf8') : '';
  const saved = marker ? preservedScreenOutputsSchema.parse(JSON.parse(marker)).preservedExternalOutputs : null;
  if (!hasJournal) return saved;
  const journal = journalSchema.parse(JSON.parse((await readProjectBytes(root, artifactPath(journalName), true)).toString('utf8')));
  if (!completed) {
    if (journal.schemaVersion === 1) await verifyUntouchedLegacyJournal(root, journal.entries);
    else await rollbackOutputs(root, directory, journal.entries, installed);
  }
  const preserved = new Set(saved);
  for (const entry of journal.entries) {
    if (!matchesOriginalOutput(root, entry)) preserved.add(entry.target);
  }
  const paths = [...preserved];
  if (!saved || saved.length !== paths.length) await recordRollback(root, paths);
  return paths;
}

async function cleanScreenBuildArtifacts(root: string, directory: string): Promise<string | undefined> {
  let retained: string | undefined;
  for (const name of await readdir(directory)) {
    if (name === journalName || name === commitName || name === rollbackName) continue;
    if (stagingName.test(name)) {
      const filename = path.join(directory, name);
      const info = await entryStat(filename);
      if (!info) continue;
      if (!info.isFile()) {
        // Move the directory entry itself. The link target or directory contents are never opened.
        if (!retained) {
          retained = `${transaction}-retained-${randomUUID()}`;
          await mkdir(await resolveProjectPath(root, retained, local), { mode: 0o700 });
        }
        const destination = await resolveProjectPath(root, `${retained}/${name}`, local);
        const parent = inspectScreenPath(root, transaction, local);
        if (!parent.stat?.isDirectory()) throw screenConflict('Expected a screen build journal directory', transaction);
        renameSync(path.join(parent.filename, name), destination);
        await syncDirectory(path.dirname(destination));
        continue;
      }
    } else if (name !== pendingName && name !== rollbackPendingName && name !== viewName && !backupName.test(name)) {
      throw screenConflict('Unexpected entry in the screen build journal', artifactPath(name));
    }
    await removeArtifact(root, name);
  }
  return retained;
}

/** Runs under the editor's source lock. An uncommitted generation rolls back; a committed one only needs cleanup. */
export async function recoverScreenOutputs(root: string, { installed }: {
  installed?: ReadonlyMap<string, ScreenFileVersion>;
} = {}): Promise<boolean> {
  const directory = await transactionDirectory(root);
  if (!directory) return false;
  const contents = await readdir(directory);
  const hasJournal = contents.includes(journalName);
  const completion = contents.filter(name => name === commitName || name === rollbackName);
  if (completion.length > 1) throw screenConflict('Contradictory screen build completion markers', transaction);
  let [marker] = completion;
  if (marker) await artifactFile(root, marker);
  if (hasJournal) await artifactFile(root, journalName);
  if (marker === rollbackName || !marker && hasJournal) {
    const preservedExternalOutputs = await completeRollback(root, directory, hasJournal, marker === rollbackName, installed);
    await preserveScreenOutputs(root, preservedExternalOutputs);
    marker = rollbackName;
  }
  if (hasJournal || marker === rollbackName) await switchScreenOutputView(root, false);
  const retained = await cleanScreenBuildArtifacts(root, directory);
  // Keep the completion marker until journal removal is durable.
  if (hasJournal) await removeArtifact(root, journalName);
  await syncDirectory(directory);
  if (marker) await removeArtifact(root, marker);
  await rmdir(directory);
  await syncDirectory(path.dirname(directory));
  if (retained) throw screenConflict('Unexpected screen build staging entries preserved outside the active journal', retained);
  return true;
}
