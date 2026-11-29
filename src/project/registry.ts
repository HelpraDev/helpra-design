import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { RegistryEntry } from '../contracts/project.js';
import { isMissing, jsonText, replaceFile, sameFilesystemPath } from './paths.js';

const entrySchema = z.object({ workingCopyId: z.string().min(1), projectId: z.string().min(1), name: z.string().min(1).optional(), rootPath: z.string().min(1), gitRoot: z.string().optional(), designSubdir: z.string().optional(), lastOpenedAt: z.string() });
const registrySchema = z.strictObject({ schemaVersion: z.literal(1), entries: z.array(entrySchema) });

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
  private entries: RegistryEntry[] = [];
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly stateDir: string) {}
  async load(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const filename = path.join(this.stateDir, 'registry.json');
    try { this.entries = registrySchema.parse(JSON.parse(await readFile(filename, 'utf8'))).entries; }
    catch (error) {
      if (!isMissing(error)) throw new DesignError('invalid_input', 'Local registry is corrupt; restore registry.json from backup');
      try { await writeFile(filename, jsonText({ schemaVersion: 1, entries: [] }), { flag: 'wx', mode: 0o600 }); }
      catch (race) {
        if (!(race instanceof Error && 'code' in race && race.code === 'EEXIST')) throw race;
        this.entries = registrySchema.parse(JSON.parse(await readFile(filename, 'utf8'))).entries;
      }
    }
  }
  list(): RegistryEntry[] { return structuredClone(this.entries); }
  get(id: string): RegistryEntry { const entry = this.entries.find((item) => item.workingCopyId === id); if (!entry) throw new DesignError('project_not_registered', 'Open this working copy before accessing its files'); return structuredClone(entry); }
  async upsert(entry: RegistryEntry): Promise<UpsertRegistryResult> {
    entry = entrySchema.parse(entry);
    const write = this.queue.then(async (): Promise<UpsertRegistryResult> => {
      const next = structuredClone(this.entries);
      const byId = next.findIndex((item) => item.workingCopyId === entry.workingCopyId);
      const byRoot = byId === -1 ? next.findIndex((item) => sameFilesystemPath(item.rootPath, entry.rootPath)) : -1;
      let action: 'inserted' | 'updated';
      let stored = structuredClone(entry);
      let warning: Diagnostic | undefined;
      if (byId !== -1) {
        next[byId] = stored;
        action = 'updated';
      } else if (byRoot !== -1) {
        const previous = next[byRoot];
        if (!previous) throw new DesignError('invalid_input', 'Registry entry disappeared during update');
        stored = { ...stored, workingCopyId: previous.workingCopyId };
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
      return { action, entry: structuredClone(stored), duplicateWorkingCopyIds, ...(warning ? { warning } : {}) };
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

  private async save(entries: RegistryEntry[]): Promise<void> {
    const temporary = path.join(this.stateDir, `registry-${randomUUID()}.tmp`);
    await writeFile(temporary, jsonText({ schemaVersion: 1, entries }), { flag: 'wx', mode: 0o600 });
    await replaceFile(temporary, path.join(this.stateDir, 'registry.json'));
    this.entries = entries;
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
