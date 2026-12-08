import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import { manifestSchema, type RegistryEntry } from '../contracts/project.js';
import { isMissing, jsonText, replaceFile, sameFilesystemPath } from './paths.js';
import { rebaseManagedRegistryEntry } from './managed-registry-paths.js';
import { registeredDirectoryIdentity, type DirectoryIdentity } from './checkpoint-directories.js';
import { parseFile } from './format.js';

const entrySchema = z.object({ workingCopyId: z.string().min(1), projectId: z.string().min(1), name: z.string().min(1).optional(), rootPath: z.string().min(1), gitRoot: z.string().optional(), designSubdir: z.string().optional(), lastOpenedAt: z.string(),
  checkpointIdentity: z.object({ dev: z.string(), ino: z.string() }).optional() });
const registrySchema = z.strictObject({ schemaVersion: z.literal(1), entries: z.array(entrySchema) });
type StoredEntry = z.infer<typeof entrySchema>;
const publicEntry = ({ checkpointIdentity: _identity, ...entry }: StoredEntry): RegistryEntry => entry;

export interface UpsertRegistryResult {
  action: 'inserted' | 'updated';
  entry: RegistryEntry;
  duplicateWorkingCopyIds: string[];
  warning?: Diagnostic;
}

async function pathExists(rootPath: string): Promise<boolean> {
  try {
    const stat = await lstat(rootPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Compatible standalone adapter. The local file never enters a portable project/export. */
export class LocalRegistry {
  private entries: StoredEntry[] = [];
  private byId = new Map<string, StoredEntry>();
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly stateDir: string, private readonly managed = false) {}
  private async read(filename: string): Promise<StoredEntry[]> {
    const { entries } = registrySchema.parse(JSON.parse(await readFile(filename, 'utf8')));
    return entries.map(entry => this.managed ? rebaseManagedRegistryEntry(entry, this.stateDir, 'projects') : entry);
  }
  async load(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const filename = path.join(this.stateDir, 'registry.json');
    try { this.entries = await this.read(filename); }
    catch (error) {
      if (!isMissing(error)) throw new DesignError('invalid_input', 'Local registry is corrupt; restore registry.json from backup');
      try { await writeFile(filename, jsonText({ schemaVersion: 1, entries: [] }), { flag: 'wx', mode: 0o600 }); }
      catch (race) {
        if (!(race instanceof Error && 'code' in race && race.code === 'EEXIST')) throw race;
        this.entries = await this.read(filename);
      }
    }
    this.byId = new Map(this.entries.map(entry => [entry.workingCopyId, entry]));
    const verified = await Promise.all(this.entries.map(async entry => {
      if (entry.checkpointIdentity) return entry;
      try {
        const before = await registeredDirectoryIdentity(entry.rootPath);
        if ((await parseFile(entry.rootPath, 'design.manifest.json', manifestSchema)).projectId !== entry.projectId) return entry;
        const after = await registeredDirectoryIdentity(entry.rootPath);
        return before.dev === after.dev && before.ino === after.ino ? { ...entry, checkpointIdentity: after } : entry;
      } catch { return entry; }
    }));
    if (verified.some((entry, index) => entry !== this.entries[index])) {
      try { await this.save(verified); }
      catch { /* Read access remains available; a failed migration grants no permission to rotate. */ }
    }
  }
  list(): RegistryEntry[] { return this.entries.map(publicEntry); }
  find(id: string): RegistryEntry | undefined { const entry = this.byId.get(id); return entry && publicEntry(entry); }
  checkpointIdentity(id: string): DirectoryIdentity | undefined { return this.byId.get(id)?.checkpointIdentity; }
  get(id: string): RegistryEntry { const entry = this.find(id); if (!entry) throw new DesignError('project_not_registered', 'Open this working copy before accessing its files'); return entry; }
  async upsert(raw: RegistryEntry, checkpointIdentity?: DirectoryIdentity): Promise<UpsertRegistryResult> {
    const entry = entrySchema.parse({ ...raw, checkpointIdentity });
    const write = this.queue.then(async (): Promise<UpsertRegistryResult> => {
      if (entry.checkpointIdentity) {
        const registered = await registeredDirectoryIdentity(entry.rootPath);
        if (registered.dev !== entry.checkpointIdentity.dev || registered.ino !== entry.checkpointIdentity.ino) {
          throw new DesignError('source_conflict', 'Project directory changed while it was being opened');
        }
      }
      const next = structuredClone(this.entries);
      const byId = next.findIndex((item) => item.workingCopyId === entry.workingCopyId);
      const byRoot = byId === -1 ? next.findIndex((item) => sameFilesystemPath(item.rootPath, entry.rootPath)) : -1;
      let action: 'inserted' | 'updated';
      let stored = structuredClone(entry);
      let warning: Diagnostic | undefined;
      if (byId !== -1) {
        const previous = next[byId];
        if (previous?.rootPath === stored.rootPath) stored.checkpointIdentity ??= previous.checkpointIdentity;
        next[byId] = stored;
        action = 'updated';
      } else if (byRoot !== -1) {
        const previous = next[byRoot];
        if (!previous) throw new DesignError('invalid_input', 'Registry entry disappeared during update');
        stored = { ...stored, workingCopyId: previous.workingCopyId };
        stored.checkpointIdentity ??= previous.checkpointIdentity;
        next[byRoot] = stored;
        action = 'updated';
        warning = {
          code: 'duplicate_project_updated',
          severity: 'warning',
          message: 'Project directory is already registered; updated the existing entry instead of creating a duplicate.',
          targetId: stored.projectId,
        };
      } else {
        const sameProjectIndexes = next.map((item, index) => item.projectId === stored.projectId ? index : -1).filter((index) => index !== -1);
        let replacedStale = false;
        for (const index of sameProjectIndexes) {
          const candidate = next[index];
          if (candidate && !(await pathExists(candidate.rootPath))) {
            stored = { ...stored, workingCopyId: candidate.workingCopyId };
            next[index] = stored;
            replacedStale = true;
            warning = {
              code: 'duplicate_project_updated',
              severity: 'warning',
              message: 'Updated the existing project entry whose previous directory is no longer present.',
              targetId: stored.projectId,
            };
            break;
          }
        }
        if (replacedStale) {
          action = 'updated';
        } else {
          next.push(stored);
          action = 'inserted';
          if (sameProjectIndexes.length > 0) {
            warning = {
              code: 'duplicate_project_id',
              severity: 'warning',
              message: `Project "${stored.projectId}" is already registered in another working copy; opened as an additional working copy.`,
              targetId: stored.projectId,
            };
          }
        }
      }
      const duplicateWorkingCopyIds = next
        .filter((item) => item.projectId === stored.projectId && item.workingCopyId !== stored.workingCopyId)
        .map((item) => item.workingCopyId);
      await this.save(next);
      return { action, entry: publicEntry(stored), duplicateWorkingCopyIds, ...(warning ? { warning } : {}) };
    });
    this.queue = write.then(() => undefined, () => undefined);
    return write;
  }
  updateName(workingCopyId: string, name: string): Promise<void> {
    const write = this.queue.then(async () => {
      const entry = this.entries.find(item => item.workingCopyId === workingCopyId);
      if (!entry || entry.name === name) return;
      await this.save(this.entries.map(item => item === entry ? { ...item, name } : item));
    });
    this.queue = write.then(() => undefined, () => undefined);
    return write;
  }

  private async save(entries: StoredEntry[]): Promise<void> {
    const temporary = path.join(this.stateDir, `registry-${randomUUID()}.tmp`);
    await writeFile(temporary, jsonText({ schemaVersion: 1, entries }), { flag: 'wx', mode: 0o600, flush: true });
    try { await replaceFile(temporary, path.join(this.stateDir, 'registry.json')); }
    finally { await unlink(temporary).catch(() => undefined); }
    this.entries = entries;
    this.byId = new Map(entries.map(entry => [entry.workingCopyId, entry]));
  }

  async remove(workingCopyId: string): Promise<boolean> {
    const write = this.queue.then(async (): Promise<boolean> => {
      const next = this.entries.filter((item) => item.workingCopyId !== workingCopyId);
      if (next.length === this.entries.length) return false;
      await this.save(next);
      return true;
    });
    this.queue = write.then(() => undefined, () => undefined);
    return write;
  }
}
