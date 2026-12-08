import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readStoredRecents, recentItemKey, recentItemSchema, recentsByTime, type RecentItem } from '../contracts/recents.js';
import { jsonText, replaceFile } from './paths.js';

const recentsStoreSchema = z.strictObject({ schemaVersion: z.literal(1), items: z.array(z.unknown()) });

/** Local user navigation history stored in <stateDir>/recents.json (mode 0600). Never enters portable projects. */
export class LocalRecents {
  private items: RecentItem[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly stateDir: string) {}

  async load(projects: ReadonlyMap<string, string>, validate: (items: RecentItem[]) => Promise<RecentItem[]>): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    let raw: unknown[];
    try {
      const saved = await readFile(path.join(this.stateDir, 'recents.json'), 'utf8');
      raw = recentsStoreSchema.parse(JSON.parse(saved)).items;
    } catch {
      return; // A missing or corrupt cache does not block startup.
    }
    this.items = readStoredRecents(raw, projects);
    try {
      const keys = new Set<string>();
      const duplicateKeys = new Set<string>();
      for (const item of this.items) {
        const key = recentItemKey(item);
        if (keys.has(key)) duplicateKeys.add(key);
        keys.add(key);
      }
      const duplicated = this.items.filter(item => duplicateKeys.has(recentItemKey(item)));
      const unique = this.items.filter(item => !duplicateKeys.has(recentItemKey(item)));
      // Opening Home validates requested visits; startup only needs to resolve old duplicates.
      const validated = recentsByTime(duplicated.length ? [...unique, ...await validate(duplicated)] : unique);
      if (JSON.stringify(raw) !== JSON.stringify(validated)) await this.persist(validated);
    } catch {
      // Keep the parsed candidates if validation or the atomic write failed.
    }
  }

  list(): RecentItem[] {
    return structuredClone(this.items);
  }

  private async persist(next: RecentItem[]): Promise<void> {
    const sorted = recentsByTime(next);
    const temporary = path.join(this.stateDir, `recents-${randomUUID()}.tmp`);
    await writeFile(temporary, jsonText({ schemaVersion: 1, items: sorted }), { flag: 'wx', mode: 0o600 });
    await replaceFile(temporary, path.join(this.stateDir, 'recents.json'));
    this.items = sorted;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const job = this.queue.then(fn);
    this.queue = job.then(() => undefined, () => undefined);
    return job;
  }

  touch(item: RecentItem): Promise<RecentItem> {
    const parsed = recentItemSchema.parse(item);
    return this.enqueue(async () => {
      const key = recentItemKey(parsed);
      const current = this.items.find(entry => recentItemKey(entry) === key);
      if (!current || Date.parse(current.openedAt) <= Date.parse(parsed.openedAt)) {
        await this.persist([parsed, ...this.items.filter(entry => recentItemKey(entry) !== key)]);
      }
      return structuredClone(parsed);
    });
  }

  removeProject(workingCopyId: string): Promise<void> {
    return this.enqueue(async () => {
      const next = this.items.filter((entry) => !(entry.kind === 'canvas' && entry.workingCopyId === workingCopyId));
      if (next.length !== this.items.length) await this.persist(next);
    });
  }

  removeCanvas(workingCopyId: string, canvasId: string): Promise<void> {
    return this.enqueue(async () => {
      const next = this.items.filter(
        (entry) => !(entry.kind === 'canvas' && entry.workingCopyId === workingCopyId && entry.canvasId === canvasId),
      );
      if (next.length !== this.items.length) await this.persist(next);
    });
  }

  removeDesignSystem(systemId: string): Promise<void> {
    return this.enqueue(async () => {
      const next = this.items.filter((entry) => !(entry.kind === 'design_system' && entry.systemId === systemId));
      if (next.length !== this.items.length) await this.persist(next);
    });
  }

  renameProject(workingCopyId: string, projectName: string): Promise<void> {
    return this.enqueue(async () => {
      let changed = false;
      const next = this.items.map((entry) => {
        if (entry.kind === 'canvas' && entry.workingCopyId === workingCopyId && entry.projectName !== projectName) {
          changed = true;
          return { ...entry, projectName };
        }
        return entry;
      });
      if (changed) await this.persist(next);
    });
  }
}
