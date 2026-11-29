import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DesignError, revisionSchema } from '../contracts/common.js';
import { atomicProjectWrite, isMissing, resolveProjectPath } from './paths.js';

const viewFile = '.system/local/source-view';

// Each change of view has a distinct identity, including a rollback to live source.
export async function publishSourceView(root: string, savedRevision?: string) {
  await atomicProjectWrite(root, viewFile, savedRevision ?? randomUUID(), true);
}

async function readView(root: string) {
  let handle;
  try {
    const path = await resolveProjectPath(root, viewFile, { internal: true });
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) { if (isMissing(error)) return; throw error; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 100) throw new DesignError('source_conflict', 'Invalid canonical read view');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

/** During publication readers use the immutable before image. Retry a live read
 * that straddled a transaction, including one completed in another process. */
export async function readSourceView<T>(root: string, live: (view: string | undefined) => Promise<T>, saved: (revision: string) => Promise<T>): Promise<T> {
  for (;;) {
    const view = await readView(root);
    if (view?.startsWith('sha256:')) return saved(revisionSchema.parse(view));
    if (view && !/^[a-f0-9-]{36}$/.test(view)) throw new DesignError('source_conflict', 'Invalid canonical read view');
    let result: T;
    try { result = await live(view); }
    catch (error) {
      if (view === await readView(root)) throw error;
      continue;
    }
    if (view === await readView(root)) return result;
  }
}
