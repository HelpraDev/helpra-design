import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DesignError, revisionSchema } from '../contracts/common.js';
import { atomicProjectWrite, isMissing, resolveProjectPath } from './paths.js';

export const sourceViewPath = '.system/local/source-view';
const liveView = /^[a-f0-9-]{36}$/u;

export function newSourceView({ pending = false } = {}): string {
  const identity = randomUUID();
  return pending ? `pending:${identity}` : identity;
}

// Each change of view has a distinct identity, including a rollback to live source.
export async function publishSourceView(root: string, savedRevision?: string) {
  await atomicProjectWrite(root, sourceViewPath, savedRevision ?? newSourceView(), true);
}

/** A short metadata write can defer live readers without creating a full snapshot. */
export async function deferLiveSourceView(root: string): Promise<void> {
  await atomicProjectWrite(root, sourceViewPath, newSourceView({ pending: true }), true);
}

async function readView(root: string) {
  let handle;
  try {
    const path = await resolveProjectPath(root, sourceViewPath, { internal: true });
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) { if (isMissing(error)) return; throw error; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 100) throw new DesignError('source_conflict', 'Invalid canonical read view');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

export async function requireLiveSourceView(root: string): Promise<void> {
  const view = await readView(root);
  if (view && !liveView.test(view)) {
    throw new DesignError('writer_busy', 'A source transaction requires recovery before building screens');
  }
}

/** During publication readers use the immutable before image. Retry a live read
 * that straddled a transaction, including one completed in another process. */
export async function readSourceView<T>(root: string, live: (view: string | undefined) => Promise<T>, saved: (revision: string) => Promise<T>): Promise<T> {
  const deadline = Date.now() + 1000;
  for (;;) {
    const view = await readView(root);
    if (view?.startsWith('sha256:')) return saved(revisionSchema.parse(view));
    if (view && /^pending:[a-f0-9-]{36}$/.test(view)) {
      if (Date.now() >= deadline) throw new DesignError('writer_busy', 'The project source is being updated');
      await delay(10);
      continue;
    }
    if (view && !liveView.test(view)) throw new DesignError('source_conflict', 'Invalid canonical read view');
    let result: T;
    try { result = await live(view); }
    catch (error) {
      if (view === await readView(root)) throw error;
      continue;
    }
    if (view === await readView(root)) return result;
  }
}
