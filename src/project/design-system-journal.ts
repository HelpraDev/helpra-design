import { unlink } from 'node:fs/promises';
import { z } from 'zod';
import { DesignError, hashSchema, relativePathSchema } from '../contracts/common.js';
import { atomicProjectWrite, hashBytes, isMissing, jsonText, readProjectBytes, resolveProjectPath } from './paths.js';

const journalSchema = z.strictObject({
  version: z.literal(1),
  changes: z.array(z.strictObject({
    path: relativePathSchema, before: z.string().nullable(), afterHash: hashSchema.nullable(),
  })),
});

export type DesignSystemBackup = z.infer<typeof journalSchema>['changes'][number];

export function designSystemJournal(directory: string, root: string) {
  const file = `ds-${hashBytes(root).slice(7)}.json`;
  const clear = async () => {
    await unlink(await resolveProjectPath(directory, file)).catch(error => { if (!isMissing(error)) throw error; });
  };
  async function recover(rollback = false): Promise<void> {
    let journal: z.infer<typeof journalSchema>;
    try {
      journal = journalSchema.parse(JSON.parse((await readProjectBytes(directory, file)).toString('utf8')));
    } catch (error) {
      if (isMissing(error)) return;
      throw new DesignError('source_conflict', 'A design-system write journal requires recovery');
    }
    const changes = await Promise.all(journal.changes.map(async change => {
      const before = change.before === null ? null : Buffer.from(change.before, 'base64');
      const current = await readProjectBytes(root, change.path).catch(error => { if (isMissing(error)) return null; throw error; });
      const actual = current === null ? null : hashBytes(current);
      const beforeHash = before === null ? null : hashBytes(before);
      if (actual !== beforeHash && actual !== change.afterHash) {
        throw new DesignError('source_conflict', 'A design-system file changed during an unfinished write', { path: change.path });
      }
      return { path: change.path, before, actual, beforeHash, afterHash: change.afterHash };
    }));
    if (rollback || changes.some(change => change.actual !== change.afterHash)) {
      for (const change of changes.reverse()) {
        if (change.actual === change.beforeHash) continue;
        if (change.before === null) await unlink(await resolveProjectPath(root, change.path));
        else await atomicProjectWrite(root, change.path, change.before);
      }
    }
    await clear();
  }
  return {
    start: (changes: DesignSystemBackup[]) => atomicProjectWrite(directory, file, jsonText({ version: 1, changes })),
    clear,
    recover,
  };
}
