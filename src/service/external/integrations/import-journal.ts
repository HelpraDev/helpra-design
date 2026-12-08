import { mkdir, readdir, rm, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { gitOidSchema, gitSourceSchema } from '../../../contracts/external-integrations.js';
import { systemUiLibraryRefSchema } from '../../../contracts/system-ui-library.js';
import { seedProfileSchema } from '../git/seed-reservation-schema.js';
import { uiBindingSchema } from '../git/auto-sync-protocol.js';
import { idSchema, revisionSchema } from '../../../contracts/common.schemas.js';
import { DesignError } from '../../../contracts/design-error.js';
import { entryStat, isMissing, resolveProjectPath, validateCanonicalDirectory } from '../../../project/paths.js';
import { serializeSourceWrite } from '../../../project/transactions.js';
import { ensurePrivateDirectory, readPrivateFile, syncDirectory, writePrivateFile } from '../private-storage.js';

const actorSchema = z.strictObject({ userId: z.uuid(), name: z.string().min(1).max(200) });
const project = z.strictObject({ kind: z.literal('project'), topology: z.strictObject({
  actor: actorSchema, revision: revisionSchema,
}).optional() });
const gitRegistration = z.strictObject({
  binding: gitSourceSchema, oid: gitOidSchema, profileVersion: z.number().int().positive(), seeded: z.boolean(),
  receipt: z.strictObject({ actor: z.string(), requestId: z.uuid(), fingerprint: z.string() }).optional(),
});
const systemPublish = z.strictObject({
  name: z.string().min(1).max(200), actor: actorSchema.optional(),
  system: gitRegistration, library: systemUiLibraryRefSchema,
  uiBinding: uiBindingSchema.omit({ systemId: true, version: true, previousOid: true }).optional(),
  uiProfileVersion: z.number().int().positive().optional(), uiOid: gitOidSchema,
  destination: gitSourceSchema, expectedOid: gitOidSchema.nullable(),
  phase: z.enum(['prepared', 'push_started', 'abandoning']).optional(),
  abandonedHead: gitOidSchema.nullable().optional(),
  originProfile: seedProfileSchema.optional(), destinationProfile: seedProfileSchema.optional(),
  rootIdentity: z.string().optional(),
});
const journalSchema = z.discriminatedUnion('kind', [project,
  z.strictObject({ kind: z.literal('system'), systemId: idSchema, publication: systemPublish.optional() }),
]);
export type ImportJournal = z.infer<typeof journalSchema>;
export type ImportActor = z.infer<typeof actorSchema>;
const journalFile = 'publish.json';
const stagePrefix = '.git-import-';
const groups = { project: 'projects', system: 'systems' } as const;
const phaseFileLimit = 16 * 1024;

export function serializeGitImport<T>(workspaceRoot: string, run: () => Promise<T>): Promise<T> {
  return serializeSourceWrite(path.join(workspaceRoot, '.git-import'), run);
}

export const gitSystemLifecycleWaitLimit = 16;
const waitingSystemLifecycle = new Map<string, number>();

export function serializeGitSystemLifecycle<T>(workspaceRoot: string, run: () => Promise<T>): Promise<T> {
  const key = path.normalize(workspaceRoot);
  const waiting = waitingSystemLifecycle.get(key) ?? 0;
  if (waiting >= gitSystemLifecycleWaitLimit) {
    return Promise.reject(new DesignError('resource_limit', 'The Git design system queue is full.'));
  }
  waitingSystemLifecycle.set(key, waiting + 1);
  return serializeGitImport(workspaceRoot, () => {
    const remaining = (waitingSystemLifecycle.get(key) ?? 1) - 1;
    if (remaining) waitingSystemLifecycle.set(key, remaining);
    else waitingSystemLifecycle.delete(key);
    return run();
  });
}

async function groupDirectory(workspaceRoot: string, kind: ImportJournal['kind'], create: boolean) {
  const root = await validateCanonicalDirectory(workspaceRoot);
  const group = await resolveProjectPath(root, groups[kind]);
  if (!create && !await entryStat(group)) return;
  if (create && await mkdir(group, { recursive: true, mode: 0o700 })) await syncDirectory(root);
  return validateCanonicalDirectory(group, { requireCanonical: true });
}

export async function beginImport(workspaceRoot: string, kind: ImportJournal['kind'], id: string) {
  const group = await groupDirectory(workspaceRoot, kind, true);
  if (!group) throw new Error('Git import directory is unavailable.');
  const stage = path.join(group, stagePrefix + z.uuid().parse(id));
  await ensurePrivateDirectory(stage);
  return new GitImportStage(id, group, stage);
}

export class GitImportStage {
  readonly candidate: string;
  constructor(readonly id: string, readonly group: string, readonly directory: string) {
    this.candidate = path.join(directory, 'source');
  }

  async record(): Promise<ImportJournal | undefined> {
    try {
      const raw = await readPrivateFile(path.join(this.directory, journalFile), phaseFileLimit);
      return raw === undefined ? undefined : journalSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
  }

  async prepare(record: ImportJournal) {
    await writePrivateFile(path.join(this.directory, journalFile), JSON.stringify(journalSchema.parse(record)));
  }

  target(record: ImportJournal): Promise<string> {
    return resolveProjectPath(this.group, record.kind === 'project' ? 'git-' + this.id : record.systemId);
  }

  async identity(root: string) {
    const info = await stat(await validateCanonicalDirectory(root, { requireCanonical: true }), { bigint: true });
    return String(info.dev) + ':' + String(info.ino);
  }

  async publish(record: ImportJournal) {
    const target = await this.target(record);
    if (await entryStat(target)) throw new DesignError('source_conflict', 'The Git import destination already exists.');
    await rename(this.candidate, target);
    await syncDirectory(this.group);
    await syncDirectory(this.directory);
    return target;
  }

  async clear() {
    await rm(this.directory, { recursive: true, force: true });
    await syncDirectory(this.group);
  }
}

export async function recoverImportStages(workspaceRoot: string, recover: (stage: GitImportStage, record?: ImportJournal) => Promise<void>) {
  for (const kind of ['project', 'system'] as const) {
    const group = await groupDirectory(workspaceRoot, kind, false);
    if (!group) continue;
    for (const entry of await readdir(group, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(stagePrefix)) continue;
      const id = z.uuid().safeParse(entry.name.slice(stagePrefix.length));
      if (!id.success) continue;
      const stage = new GitImportStage(id.data, group, path.join(group, entry.name));
      let record: ImportJournal | undefined;
      try { record = await stage.record(); }
      catch (error) {
        console.warn('Unreadable Git import journal:', stage.id, error instanceof DesignError ? error.code : 'git_source_reconciliation');
        continue;
      }
      await recover(stage, record);
    }
  }
}
