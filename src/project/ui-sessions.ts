import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { idSchema } from '../contracts/common.schemas.js';
import { uiStateSchema, type UiState } from '../contracts/ui-session.js';
import { isMissing, jsonText, replaceFile } from './paths.js';

const sessionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projects: z.record(idSchema, uiStateSchema),
  selectedIde: idSchema.max(64).optional(),
  orcaEditor: z.union([z.literal('modern'), z.record(idSchema, z.string().min(1))]).optional(),
});

const sessionWrites = new Map<string, Promise<void>>();

export class LocalUiSessions {
  constructor(private readonly directory: string) {}

  private filename(session: string): string {
    if (!/^[a-f0-9]{64}$/.test(session)) throw new Error('Invalid UI session storage key');
    return path.join(this.directory, `${session}.json`);
  }

  private async record(session: string): Promise<z.infer<typeof sessionSchema>> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.filename(session), 'utf8'));
      return sessionSchema.parse(raw);
    } catch (error) {
      if (isMissing(error)) return { schemaVersion: 1, projects: {} };
      throw error;
    }
  }

  async read(session: string): Promise<Record<string, UiState>> {
    return (await this.record(session)).projects;
  }

  async selectedIde(session: string): Promise<string | undefined> {
    return (await this.record(session)).selectedIde;
  }

  selectIde(session: string, selectedIde: string): Promise<void> {
    return this.update(session, record => ({ ...record, selectedIde }));
  }

  async orcaEditor(session: string) {
    await sessionWrites.get(this.filename(session));
    return (await this.record(session)).orcaEditor;
  }

  markModernOrcaEditor(session: string): Promise<void> {
    return this.update(session, record => record.orcaEditor === 'modern' ? record : { ...record, orcaEditor: 'modern' });
  }

  async bindLegacyOrcaEditor(session: string, workingCopyId: string, worktreeId: string): Promise<boolean> {
    let bound = false;
    await this.update(session, record => {
      if (record.orcaEditor === 'modern') return record;
      const existing = record.orcaEditor && Object.hasOwn(record.orcaEditor, workingCopyId) ? record.orcaEditor[workingCopyId] : undefined;
      bound = existing === undefined || existing === worktreeId;
      return existing === undefined ? { ...record, orcaEditor: { ...record.orcaEditor, [workingCopyId]: worktreeId } } : record;
    });
    return bound;
  }

  save(session: string, workingCopyId: string, state: UiState): Promise<void> {
    return this.update(session, record => ({ ...record, projects: { ...record.projects, [workingCopyId]: state } }));
  }

  private async update(session: string, change: (record: z.infer<typeof sessionSchema>) => z.infer<typeof sessionSchema>): Promise<void> {
    const filename = this.filename(session);
    const previous = sessionWrites.get(filename) ?? Promise.resolve();
    const write = previous.catch(() => undefined).then(async () => {
      const previousRecord = await this.record(session);
      const record = change(previousRecord);
      if (record === previousRecord) return;
      const temporary = `${filename}.${randomUUID()}.tmp`;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeFile(temporary, jsonText(record), { flag: 'wx', mode: 0o600 });
      try { await replaceFile(temporary, filename); }
      finally { await rm(temporary, { force: true }); }
    });
    sessionWrites.set(filename, write);
    try { await write; }
    finally { if (sessionWrites.get(filename) === write) sessionWrites.delete(filename); }
  }
}
