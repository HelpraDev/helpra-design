import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { artboardTopologyPatchSchema } from '../contracts/artboard-topology.js';
import { artboardPositionUpdateSchema } from '../contracts/artboard-appearance.js';
import { randomUUID } from 'node:crypto';
import { changedArtboards } from './change-impact.js';
import { stageComponentDirs } from './stage-component-dirs.js';
import { acquireSourceLock } from './locks.js';
import { recoverScreenOutputs, screenOutputRecoveryPending } from './component-screen-journal.js';
import { applyChangesInputSchema, manifestSchema, type ApplyChangesInput, type ApplyChangesResult, type Manifest, type RevisionRecord } from '../contracts/project.js';
import { DesignError, diagnosticSchema, hashSchema, idSchema, relativePathSchema, revisionSchema } from '../contracts/common.js';
import { atomicProjectWrite, hashBytes, isDesignSystemPath, isMissing, jsonText, readProjectBytes, resolveProjectPath } from './paths.js';
import { loadProject, parseFile } from './format.js';
import { ensureRevisionSnapshot, forRevisionFiles, scanRevision } from './revisions.js';
import type { SourceMutationGuard } from './workspace.types.js';
import { publishSourceView } from './source-view.js';
import { checkScreenTransaction } from './screen-policy.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { sealSourceReceipt, sourceEvidenceSchema, sourceReceiptContext } from './source-receipt-context.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { assertLocalLifecycle, finishLocalLifecycle, localLifecycleIntent, localLifecycleSchema } from './workflow/lifecycle-journal.js';

export type ValidateStagedSource = (reader: SnapshotReader) => Promise<void>;
interface TransactionPort { root: string; workingCopyId: string; revision(): Promise<RevisionRecord>; guard?: SourceMutationGuard; designSystemRoot?: string; resolveDesignSystemRoot?: (manifest: Manifest) => Promise<string | undefined>; onRecovered?: () => void }
export interface Backup { path: string; original: string | null; replacement: string | null }
const resultSchema = z.strictObject({workingCopyId:idSchema,previousRevision:revisionSchema,contentRevision:revisionSchema,changedPaths:z.array(relativePathSchema),beforeSnapshot:revisionSchema,afterSnapshot:revisionSchema,impact:z.strictObject({artboardIds:z.array(idSchema)}),diagnostics:z.array(diagnosticSchema),artboardPatch:artboardTopologyPatchSchema.optional(),artboardPositions:z.array(artboardPositionUpdateSchema).optional()});
const receiptSchema = z.strictObject({payloadHash:hashSchema,result:resultSchema,evidence:sourceEvidenceSchema.optional()});
export const sourceJournalPath = '.system/local/source-journal.json';
const sourceReceiptPath = (id: string) => `.system/local/receipts/${idSchema.parse(id)}.json`;
const journalSchema = z.strictObject({phase:z.enum(['prepared','writing','committed']),backups:z.array(z.strictObject({path:relativePathSchema,original:z.string().nullable(),replacement:z.string().nullable()})),operationId:idSchema,receipt:receiptSchema.optional(),localLifecycle:localLifecycleSchema.optional()});
export type Journal = z.infer<typeof journalSchema>;
const queues = new Map<string, Promise<unknown>>();
export function serializeSourceWrite<T>(root: string, run: () => Promise<T>): Promise<T> {
  const pending = (queues.get(root) ?? Promise.resolve()).catch(() => undefined).then(run);
  queues.set(root, pending); void pending.finally(() => { if (queues.get(root) === pending) queues.delete(root); }).catch(() => undefined); return pending;
}
async function existingBytes(root: string, relative: string): Promise<Buffer | null> { try { return await readProjectBytes(root, relative); } catch (error) { if (isMissing(error)) return null; throw error; } }
export async function recoverTransactions(root: string): Promise<boolean> {
  const screenOutputsRecovered = await recoverScreenOutputs(root);
  let journal: Journal;
  try { journal = journalSchema.parse(JSON.parse((await readProjectBytes(root, sourceJournalPath, true)).toString('utf8'))); } catch (error) { if (isMissing(error)) return screenOutputsRecovered; throw new DesignError('source_conflict', 'Source journal requires recovery', { cause: String(error) }); }
  if (journal.phase !== 'committed') await rollback(root, journal.backups);
  else {
    if (!journal.receipt) throw new DesignError('source_conflict','Committed source journal is missing its receipt; preserve it for recovery');
    const receiptPath = sourceReceiptPath(journal.operationId);
    try {
      const bytes = await readProjectBytes(root, receiptPath, true);
      const existing = receiptSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (existing.payloadHash !== journal.receipt.payloadHash ||
          JSON.stringify(existing.evidence) !== JSON.stringify(journal.receipt.evidence)) throw new DesignError('operation_conflict', 'Recovered operation ID has a different receipt');
    } catch (error) {
      if (!isMissing(error)) throw error;
      await atomicProjectWrite(root, receiptPath, jsonText(journal.receipt), true);
      if (journal.receipt.evidence || journal.localLifecycle) await syncSourceDirectory(root, receiptPath);
    }
    if (journal.localLifecycle) {
      if (journal.localLifecycle.operationId !== journal.operationId) throw new DesignError('operation_conflict', 'Recovered lifecycle identity differs.');
      await finishLocalLifecycle(root, journal.localLifecycle, journal.receipt.result);
    }
  }
  await publishSourceView(root);
  await rm(await resolveProjectPath(root, sourceJournalPath, { internal: true }), { force: true });
  return true;
}
export async function recoverProject(root:string):Promise<boolean> {
  if (!await screenOutputRecoveryPending(root)) {
    try { await readProjectBytes(root, sourceJournalPath, true); }
    catch (error) { if (isMissing(error)) return false; throw error; }
  }
  return serializeSourceWrite(root, async () => {
    const release = await acquireSourceLock(root);
    try { return await recoverTransactions(root); }
    finally { await release(); }
  });
}
export async function rollback(root: string, backups: Backup[]): Promise<void> {
  let conflict: DesignError | undefined;
  for (const item of [...backups].reverse()) {
    const current = await existingBytes(root, item.path); const currentText = current?.toString('base64') ?? null;
    if (currentText === item.original) continue;
    if (currentText !== item.replacement) {
      conflict ??= new DesignError('source_conflict', 'External changes detected during rollback; journal preserved for recovery', { path: item.path });
      continue;
    }
    if (item.original === null) await rm(await resolveProjectPath(root, item.path), { force: true }); else await atomicProjectWrite(root, item.path, Buffer.from(item.original, 'base64'));
  }
  if (conflict) throw conflict;
}
export async function applyTransaction(port: TransactionPort, unknownInput: ApplyChangesInput, afterGuard?: () => Promise<void>): Promise<ApplyChangesResult> {
  const input = applyChangesInputSchema.parse(unknownInput);
  return applyPreparedTransaction(port, input.operationId, hashBytes(JSON.stringify(input)), async () => input, undefined, afterGuard);
}

const observedReplay = new AsyncLocalStorage<{ operationId: string; replayed: boolean }>();

/** Report receipt reuse from within the source lock without changing the public result. */
export async function observeSourceReplay<T>(operationId: string | undefined, run: () => Promise<T>) {
  if (!operationId) return { result: await run(), replayed: false };
  const observation = { operationId, replayed: false };
  const result = await observedReplay.run(observation, run);
  return { result, replayed: observation.replayed };
}

export async function sourceReceiptRecord(root: string, operationId: string) {
  try {
    const bytes = await readProjectBytes(root, sourceReceiptPath(operationId), true);
    return receiptSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch (error) { if (!isMissing(error)) throw error; }
}

/** The receipt is authoritative even if the process stopped before the caller received it. */
export async function sourceReceipt(root: string, operationId: string, payloadHash?: string) {
  const receipt = await sourceReceiptRecord(root, operationId);
  if (!receipt) return;
  if (payloadHash !== undefined) {
    if (receipt.payloadHash !== payloadHash) throw new DesignError('operation_conflict', 'Operation ID already used with different input');
    const observation = observedReplay.getStore();
    if (observation?.operationId === operationId) observation.replayed = true;
  }
  return receipt.result;
}

async function syncSourceDirectory(root: string, file: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path.dirname(await resolveProjectPath(root, file, { internal: true })), 'r');
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function writeSourceJournal(root: string, journal: Journal, durable = false): Promise<void> {
  await atomicProjectWrite(root, sourceJournalPath, jsonText(journal), true);
  if (durable) await syncSourceDirectory(root, sourceJournalPath);
}

export async function publishSourceReceipt(root: string, journal: Journal, payloadHash: string, result: ApplyChangesResult): Promise<void> {
  const evidence = await sealSourceReceipt(root, journal.operationId, result);
  const lifecycle = localLifecycleIntent();
  if (lifecycle) journal.localLifecycle = lifecycle;
  journal.receipt = { payloadHash, result, ...(evidence ? { evidence } : {}) };
  await writeSourceJournal(root, { ...journal, phase: 'committed' });
  journal.phase = 'committed';
  if (evidence || lifecycle) await syncSourceDirectory(root, sourceJournalPath);
  const file = sourceReceiptPath(journal.operationId);
  await atomicProjectWrite(root, file, jsonText(journal.receipt), true);
  if (evidence || lifecycle) await syncSourceDirectory(root, file);
  if (lifecycle) await finishLocalLifecycle(root, lifecycle, result);
}
export type PrepareSourceChanges = (before: RevisionRecord) => Promise<ApplyChangesInput>;
export async function applyPreparedTransaction(port: TransactionPort, operationId: string, payloadHash: string, prepare: PrepareSourceChanges, validate?: ValidateStagedSource, afterGuard?: () => Promise<void>) {
  return serializeSourceWrite(port.root, async () => {
    const release = await acquireSourceLock(port.root);
    try {
      if (await recoverTransactions(port.root)) port.onRecovered?.();
      const existing = await sourceReceipt(port.root, operationId, payloadHash);
      if (existing) return existing;
      const before = await port.revision();
      const input = applyChangesInputSchema.parse(await prepare(before));
      if (input.operationId !== operationId || input.workingCopyId !== port.workingCopyId) throw new DesignError('operation_conflict', 'Prepared transaction identity changed');
      return await applyLocked(port, input, before, payloadHash, validate, afterGuard);
    } finally { await release(); }
  });
}
async function applyLocked(port: TransactionPort, input: ApplyChangesInput, before: RevisionRecord, payloadHash: string, validate?: ValidateStagedSource, afterGuard?: () => Promise<void>): Promise<ApplyChangesResult> {
  const duplicate = new Set<string>();
  for (const change of input.changes) {
    await resolveProjectPath(port.root, change.path);
    if (port.designSystemRoot && isDesignSystemPath(change.path)) throw new DesignError('forbidden_path', 'Files in an external shared design system cannot be modified through a project transaction', { path: change.path });
    if (duplicate.has(change.path)) throw new DesignError('invalid_input', 'A file may only appear once in a transaction', { path: change.path });
    duplicate.add(change.path);
  }
  const diff = [];
  const backups: Backup[] = [];
  for (const change of input.changes) {
    if (change.content === null && !before.files.some(file => file.path === change.path)) throw new DesignError('forbidden_path','Deletion is outside declared revision inputs',{path:change.path});
    const current = await existingBytes(port.root, change.path); const actual = current === null ? null : hashBytes(current);
    diff.push({ path: change.path, beforeHash: change.expectedHash, afterHash: actual });
    backups.push({ path: change.path, original: current?.toString('base64') ?? null, replacement: change.content === null ? null : Buffer.from(change.content, change.encoding ?? 'utf8').toString('base64') });
  }
  if (before.contentRevision !== input.expectedRevision || diff.some((entry) => entry.beforeHash !== entry.afterHash)) throw new DesignError('source_conflict', 'Source changed since this edit was prepared', { currentRevision: before.contentRevision, diff });
  await assertLocalLifecycle(port.root, input.operationId, before.contentRevision);
  await ensureRevisionSnapshot(port.root, before, { provenance: 'rollback', designSystemRoot: port.designSystemRoot });
  // Validate a complete prospective tree before any authored source is touched.
  const stagingRelative = `.system/local/transactions/${randomUUID()}`;
  const staging = await resolveProjectPath(port.root, stagingRelative, { internal: true, createParents: true });
  await mkdir(staging, { mode: 0o700 });
  try {
    await forRevisionFiles(before.files, undefined, async file => {
      if (port.designSystemRoot && isDesignSystemPath(file.path)) return;
      const destination = await resolveProjectPath(staging, file.path, { createParents: true });
      const content = await readProjectBytes(port.root, file.path, false, undefined, undefined, port.designSystemRoot);
      // The staging tree is private scratch space and is never used for recovery.
      await writeFile(destination, content, { flag: 'wx', mode: 0o600 });
    });
    for (const backup of backups) { if (backup.replacement === null) await rm(await resolveProjectPath(staging, backup.path), { force: true }); else await atomicProjectWrite(staging, backup.path, Buffer.from(backup.replacement, 'base64')); }
    const prospectiveManifest = await parseFile(staging, 'design.manifest.json', manifestSchema);
    if (input.changes.some(change => change.path === 'design.manifest.json')) {
      await stageComponentDirs(port.root, staging, before, prospectiveManifest, input.changes);
    }
    const prospectiveDsRoot = port.resolveDesignSystemRoot ? await port.resolveDesignSystemRoot(prospectiveManifest) : port.designSystemRoot;
    const prospective = await loadProject(staging, undefined, prospectiveDsRoot);
    if (!prospective.topology.canvases.length || prospective.topology.canvases.some(({ value }) => !value.pagePaths.length)) {
      throw new DesignError('invalid_input', 'A project needs at least one canvas and every canvas needs at least one page');
    }
    const expectedAfter = await scanRevision(staging, prospective.manifest, undefined, undefined, prospectiveDsRoot, { loaded: prospective });
    for (const change of input.changes) if (change.content !== null && !expectedAfter.files.some((file) => file.path === change.path)) throw new DesignError('invalid_input', 'Write is outside declared revision inputs; add its root to the manifest in the same transaction', { path: change.path });
    const stagedReader = createSnapshotReader(staging, { ...expectedAfter, available: false }, undefined, prospectiveDsRoot);
    const beforeReader = createSnapshotReader(port.root, { ...before, available: false }, undefined, port.designSystemRoot);
    await sourceReceiptContext()?.beforeWrite?.(beforeReader, stagedReader, new Set(input.changes.map(change => change.path)));
    await checkScreenTransaction(createSnapshotReader(port.root, { ...before, available: true }), stagedReader,
      prospective.manifest, prospective.topology, input);
    const impact = await changedArtboards(beforeReader, stagedReader, input.changes.map(change => change.path), prospective.topology);
    await validate?.(stagedReader);
    // Publish dependencies before their descriptors, then retire unreferenced files.
    // The journal records the same order so rollback restores references in reverse.
    const descriptors = new Map<string, number>([
      [prospective.manifest.designSystem, 1],
      ...prospective.components.map(item => [item.path, 1] as const),
      ...prospective.topology.artboards.map(item => [item.path, 1] as const),
      ...prospective.topology.pages.map(item => [item.path, 2] as const),
      ...prospective.topology.canvases.map(item => [item.path, 3] as const),
      ['design.manifest.json', 4],
    ]);
    const rank = (item: Backup) => item.replacement === null ? 5 : descriptors.get(item.path) ?? 0;
    backups.sort((a, b) => rank(a) - rank(b));
    const releaseGuard = await port.guard?.(input);
    try {
      await afterGuard?.();
      if ((await port.revision()).contentRevision !== before.contentRevision) throw new DesignError('source_conflict', 'External source edit occurred during preflight');
      const journal: Journal = { phase: 'prepared', backups, operationId: input.operationId };
      await writeSourceJournal(port.root, journal, Boolean(sourceReceiptContext() || localLifecycleIntent()));
      const started: Backup[] = [];
      try {
        journal.phase = 'writing';
        await writeSourceJournal(port.root, journal, Boolean(sourceReceiptContext() || localLifecycleIntent()));
        await publishSourceView(port.root, before.contentRevision);
        for (const backup of backups) {
          if (((await existingBytes(port.root, backup.path))?.toString('base64') ?? null) !== backup.original) throw new DesignError('source_conflict', 'External edit interrupted this transaction', { path: backup.path });
          started.push(backup);
          if (backup.replacement === null) await rm(await resolveProjectPath(port.root, backup.path), { force: true }); else await atomicProjectWrite(port.root, backup.path, Buffer.from(backup.replacement, 'base64'));
        }
        const after = await port.revision();
        if (after.contentRevision !== expectedAfter.contentRevision) throw new DesignError('source_conflict', 'External edit changed transaction output');
        await ensureRevisionSnapshot(port.root, after, { provenance: 'rollback', designSystemRoot: prospectiveDsRoot });
        const result: ApplyChangesResult = { workingCopyId: port.workingCopyId, previousRevision: before.contentRevision, contentRevision: after.contentRevision, changedPaths: input.changes.map((c) => c.path), beforeSnapshot: before.contentRevision, afterSnapshot: after.contentRevision, impact: { artboardIds: impact.artboardIds }, diagnostics: [...prospective.diagnostics, ...impact.diagnostics] };
        await publishSourceReceipt(port.root, journal, payloadHash, result);
        await publishSourceView(port.root);
        await rm(await resolveProjectPath(port.root, sourceJournalPath, { internal: true }), { force: true });
        return result;
      } catch (error) {
        if (journal.phase !== 'committed') {
          await rollback(port.root, started);
          await publishSourceView(port.root);
          await rm(await resolveProjectPath(port.root, sourceJournalPath, { internal: true }), { force: true });
        }
        throw error;
      }
    } finally { if (releaseGuard) await releaseGuard(); }
  } finally { await rm(staging, { recursive: true, force: true }); }
}
