import { fork } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PreviewLinkCommand } from './preview-link-progress.js';
import type { EntryIdentity } from './preview-cache-fs.js';

export class PreviewDeletionUnavailable extends Error {
 constructor(reason = 'native backend unavailable') { super('Verified preview deletion refused: ' + reason); }
}

export interface PreviewDeleteRequest {
 parent: string;
 parentIdentity: EntryIdentity;
 mount: string;
 descriptor?: number;
 controlledLinks?: number;
 name: string;
 expected: EntryIdentity;
 directory: boolean;
}

export type AnchoredRemoval = (request: PreviewDeleteRequest, signal?: AbortSignal) => Promise<void>;
export type NativeDeletionAction = 'identify' | 'private' | 'remove';
export interface NativeDeletion {
 remove: AnchoredRemoval;
 progress(command: PreviewLinkCommand, signal?: AbortSignal): Promise<string | undefined>;
 identify(request: PreviewDeleteRequest, signal: AbortSignal): Promise<string | undefined>;
 verifyPrivate(request: PreviewDeleteRequest, signal: AbortSignal): Promise<string | undefined>;
 close(): Promise<void>;
}

const source = import.meta.url.endsWith('.ts');
const worker = fileURLToPath(new URL(source ? './preview-delete-worker.ts' : './preview-delete-worker.js', import.meta.url));
const loader = source ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : [];
const deadlineMs = 5000;
const killEscalationMs = 250;
const shutdownDeadlineMs = 1000;
const runningNamespaces = new Set<string>();
type Reply = { id: number; code?: string; reason?: string; identity?: string };

async function openWorker(signal?: AbortSignal, namespace?: PreviewDeleteRequest, verifierRoot?: string) {
 signal?.throwIfAborted();
 const key = namespace && path.join(namespace.parent, namespace.name);
 if (key && runningNamespaces.has(key)) throw new PreviewDeletionUnavailable('previous native worker has not exited');
 if (key) runningNamespaces.add(key);
 const child = (() => {
  try { return fork(worker, verifierRoot ? ['verify', verifierRoot] : [], { execArgv: ['--max-old-space-size=128', ...loader], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true }); }
  catch (error) { if (key) runningNamespaces.delete(key); throw error; }
 })();
 const pending = new Map<number, { settle(error?: Error, identity?: string): void }>();
 let sequence = 0, stopped = false, confirmed = false;
 let force: NodeJS.Timeout | undefined;
 let finishExit: () => void = () => undefined;
 const exited = new Promise<void>(resolve => { finishExit = resolve; });
 const signalWorker = (kind: NodeJS.Signals) => {
  try { child.kill(kind); }
  catch { /* Delivery failure does not confirm exit. */ }
 };
 const stop = (error: Error, graceful = false) => {
  if (stopped) return;
  stopped = true;
  for (const task of pending.values()) task.settle(error);
  if (!confirmed) {
   force = setTimeout(() => signalWorker('SIGKILL'), killEscalationMs).unref();
   if (graceful && child.connected) child.disconnect();
   else signalWorker('SIGTERM');
  }
 };
 const confirmExit = () => {
  confirmed = true;
  clearTimeout(force);
  if (key) runningNamespaces.delete(key);
  finishExit();
 };
 child.on('error', error => {
  // Failed spawn has no PID. A running child's IPC/signal errors do not settle exit.
  if (child.pid === undefined) confirmExit();
  stop(new PreviewDeletionUnavailable(error.message));
 });
 child.once('exit', () => {
  confirmExit();
  stop(new PreviewDeletionUnavailable('native worker exited'));
 });
 child.on('message', (reply: Reply) => {
  const task = pending.get(reply.id);
  if (!task) return;
  const error = reply.reason ? Object.assign(new PreviewDeletionUnavailable(reply.reason), { code: reply.code }) : undefined;
  task.settle(error, reply.identity);
 });
 const run = (action: 'ready' | 'candidate' | 'progress' | NativeDeletionAction, request?: PreviewDeleteRequest, abort?: AbortSignal, candidate?: string, progress?: PreviewLinkCommand) =>
  new Promise<string | undefined>((resolve, reject) => {
   abort?.throwIfAborted();
   if (stopped) { reject(new PreviewDeletionUnavailable('native worker stopped')); return; }
   const id = ++sequence;
   const interrupt = () => stop(new PreviewDeletionUnavailable('native operation aborted'));
   const timer = setTimeout(() => stop(new PreviewDeletionUnavailable('native operation exceeded its deadline')), deadlineMs).unref();
   pending.set(id, { settle(error, identity) {
    pending.delete(id);
    clearTimeout(timer);
    abort?.removeEventListener('abort', interrupt);
    if (error) reject(error); else resolve(identity);
   } });
   abort?.addEventListener('abort', interrupt, { once: true });
   child.send({ id, action, request, candidate, progress, caller: process.pid }, error => {
    if (error) stop(new PreviewDeletionUnavailable('native worker communication failed'));
   });
  });
 let closing: Promise<void> | undefined;
 const close = () => closing ??= (async () => {
  stop(new PreviewDeletionUnavailable('native worker closed'), true);
  let timer: NodeJS.Timeout | undefined;
  try {
   await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(resolve, shutdownDeadlineMs); })]);
  } finally {
   clearTimeout(timer);
   // Keep the namespace fenced until exit, including if the deadline elapsed.
   if (child.connected) child.disconnect();
   child.unref();
  }
 })();
 try { await run('ready', namespace, signal); }
 catch (error) { await close(); throw error; }
 return { run, close };
}

/** A verifier gets no deletion lease. A failed child is discarded before the next independent group. */
export function previewCandidateVerifier(root: string, signal: AbortSignal) {
 let child: Awaited<ReturnType<typeof openWorker>> | undefined;
 return {
  async verify(id: string) {
   try {
    child ??= await openWorker(signal, undefined, root);
    return await child.run('candidate', undefined, signal, id);
   } catch (error) {
    await child?.close();
    child = undefined;
    throw error;
   }
  },
  close: async () => { await child?.close(); },
 };
}

export async function openPreviewDeletion(signal?: AbortSignal, namespace?: PreviewDeleteRequest,
 onUnlinked?: (entry: EntryIdentity, changed: string) => void): Promise<NativeDeletion> {
 const { run, close } = await openWorker(signal, namespace);
 return {
  async remove(request, abort) {
   const changed = await run('remove', request, abort);
   if (process.platform !== 'win32' && changed) onUnlinked?.(request.expected, changed);
  },
  progress: (command, abort) => run('progress', undefined, abort, undefined, command),
  identify: (request, abort) => run('identify', request, abort),
  verifyPrivate: (request, abort) => run('private', request, abort),
  close,
 };
}
