import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { recentItemSchema, type RecentItem } from '../contracts/recents.js';
import { isMissing, jsonText, replaceFile } from './paths.js';

const MAX_RECENTS = 12;

const recentsStoreSchema = z.strictObject({
  schemaVersion: z.literal(1),
  items: z.array(recentItemSchema),
});

function itemKey(item: RecentItem): string {
  return item.kind === 'canvas'
    ? `canvas:${item.workingCopyId}:${item.canvasId}`
    : `design_system:${item.systemId}`;
}

function sortAndTrim(items: RecentItem[]): RecentItem[] {
  return [...items]
    .sort((a, b) => b.openedAt.localeCompare(a.openedAt))
    .slice(0, MAX_RECENTS);
}

/** Local user navigation history stored in <stateDir>/recents.json (mode 0600). Never enters portable projects. */
export class LocalRecents {
  private items: RecentItem[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly stateDir: string) {}

  async load(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    try {
      const raw = await readFile(path.join(this.stateDir, 'recents.json'), 'utf8');
      this.items = sortAndTrim(recentsStoreSchema.parse(JSON.parse(raw)).items);
    } catch (error) {
      if (!isMissing(error)) {
        // Corrupt recents cache falls back to empty without blocking startup.
        this.items = [];
      }
    }
  }

  list(): RecentItem[] {
    return structuredClone(this.items);
  }

  private async persist(next: RecentItem[]): Promise<void> {
    const sorted = sortAndTrim(next);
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
      const key = itemKey(parsed);
      const next = [parsed, ...this.items.filter((entry) => itemKey(entry) !== key)];
      await this.persist(next);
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
