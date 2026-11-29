import { z } from 'zod';
import { agentDispatchSchema, dispatchIdSchema } from '../../contracts/agent-targets.js';
import { idSchema } from '../../contracts/common.js';
import { acquireSourceLock } from '../../project/locks.js';
import { atomicProjectWrite, isMissing, jsonText, readProjectBytes } from '../../project/paths.js';

export const receiptSchema = agentDispatchSchema.extend({
  workingCopyId: idSchema,
  threadId: idSchema,
  messageId: idSchema,
  recipient: z.string(),
  attempt: z.number().int().positive(),
  started: z.boolean(),
  owner: z.string(),
});
export type DispatchReceipt = z.infer<typeof receiptSchema>;
const filename = 'dispatch-receipts.json';
const indexSchema = z.record(dispatchIdSchema, receiptSchema);

export class DispatchReceipts {
  private tail = Promise.resolve();

  constructor(private readonly directory: string) {}

  async read() {
    try {
      return indexSchema.parse(JSON.parse((await readProjectBytes(this.directory, filename, true)).toString()));
    } catch (error) { if (isMissing(error)) return {}; throw error; }
  }

  change(id: string, update: (previous: DispatchReceipt | undefined) => DispatchReceipt): Promise<DispatchReceipt> {
    const task = this.tail.then(async () => {
      const unlock = await acquireSourceLock(this.directory, 'dispatch-receipts.lock');
      try {
        const records = await this.read();
        const next = update(records[id]);
        if (records[id] !== next) await atomicProjectWrite(this.directory, filename, jsonText({ ...records, [id]: next }), true);
        return next;
      } finally { await unlock(); }
    });
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }
}
