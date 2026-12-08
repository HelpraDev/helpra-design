import { opendir } from 'node:fs/promises';
import { z } from 'zod';
import { revisionSchema } from '../contracts/common.js';
import { isMissing, readProjectFile, resolveProjectPath } from './paths.js';

const receipt = z.object({ result: z.object({
  beforeSnapshot: revisionSchema, afterSnapshot: revisionSchema,
}) });
const local = '.system/local';
const receipts = `${local}/receipts`;
const internal = { internal: true, maxBytes: 64 * 1024 * 1024 } as const;

export async function sourceCheckpointRevisions(root: string): Promise<Set<string>> {
  const revisions = new Set<string>();
  function add(value: z.infer<typeof receipt> | undefined) {
    if (!value) return;
    revisions.add(value.result.beforeSnapshot);
    revisions.add(value.result.afterSnapshot);
  }
  const folder = await opendir(await resolveProjectPath(root, receipts, internal)).catch(error => {
    if (!isMissing(error)) throw error;
  });
  if (folder) for await (const entry of folder) {
    if (!entry.name.endsWith('.json')) continue;
    add(await readProjectFile(root, `${receipts}/${entry.name}`, internal,
      bytes => receipt.parse(JSON.parse(bytes.toString('utf8')))));
  }
  add(await readProjectFile(root, `${local}/source-journal.json`, internal,
    bytes => z.object({ receipt: receipt.optional() }).parse(JSON.parse(bytes.toString('utf8'))).receipt).catch(error => {
    if (!isMissing(error)) throw error;
    return undefined;
  }));
  const view = await readProjectFile(root, `${local}/source-view`, { ...internal, maxBytes: 100 },
    bytes => revisionSchema.safeParse(bytes.toString('utf8')).data).catch(error => { if (!isMissing(error)) throw error; });
  if (view) revisions.add(view);
  return revisions;
}
