import '../service/application-slot-lease.js';
import path from 'node:path';
import { openLinkProgress, type PreviewLinkCommand } from './preview-link-progress.js';
import { tryAcquireFileLease } from '../project/file-lease.js';
import { posixDeletion } from './preview-delete-posix.js';
import { windowsDeletion } from './preview-delete-win32.js';
import type { NativeDeletionAction, PreviewDeleteRequest } from './preview-delete-backend.js';

interface Job { id: number; action: 'ready' | 'candidate' | 'progress' | NativeDeletionAction; progress?: PreviewLinkCommand; candidate?: string; caller: number; request?: PreviewDeleteRequest }
type NativeOperation = (request: PreviewDeleteRequest, caller: number, action: NativeDeletionAction) => string | undefined;
const verifierRoot = process.argv[2] === 'verify' ? process.argv[3] : undefined;
// A lease breaker waits only for the synchronous inode check and close.
if (process.platform === 'linux' && !verifierRoot) process.on('SIGIO', () => {});
let backend: NativeOperation | undefined;
let progress: Awaited<ReturnType<typeof openLinkProgress>> | undefined;

function nativeBackend(): NativeOperation {
 if (process.platform !== 'win32') return posixDeletion();
 const remove = windowsDeletion();
 return (request, caller, action) => remove(request, caller, action === 'remove');
}

async function processJob(job: Job): Promise<string | undefined> {
 if (verifierRoot) {
  if (job.action === 'ready') return;
  const { cacheDirectoryName } = await import('./preview-cache-tree.js');
  if (job.action !== 'candidate' || !job.candidate || !cacheDirectoryName.test(job.candidate)) throw new Error('Invalid preview candidate');
  const { verifyPreviewCandidate } = await import('./preview-cache-record.js');
  return verifyPreviewCandidate(path.join(verifierRoot, job.candidate), job.candidate, new AbortController().signal);
 }
 if (job.action === 'candidate') throw new Error('Not a verification worker');
 if (job.action === 'progress') {
  if (!progress || !job.progress) throw new Error('Preview link ledger is unavailable');
  return progress.command(job.progress);
 }
 backend ??= nativeBackend();
 const { request } = job;
 if (job.action === 'ready' && !request) return;
 if (!request || !request.name || request.name === '.' || request.name === '..' ||
     /[/\\:]/.test(request.name) || request.name.includes('\0')) throw new Error('invalid child name');
 if (job.action === 'ready') {
  backend(request, job.caller, 'private');
  const lease = await tryAcquireFileLease(path.join(request.parent, request.name, 'worker.lease'));
  if (!lease) throw new Error('previous native worker still owns quarantine');
  // The operating system retains this lock through signal errors and parent restarts.
  process.once('disconnect', () => { try { progress?.close(); lease(); } finally { process.exit(0); } });
  progress = await openLinkProgress(path.join(request.parent, request.name));
  return;
 }
 const result = backend(request, job.caller, job.action);
 if (process.platform !== 'win32' && job.action === 'remove' && result) progress?.record(request.expected, result);
 return result;
}

process.on('message', (job: Job) => {
 void processJob(job).then(identity => process.send?.({ id: job.id, identity }), (error: unknown) => {
  process.send?.({
   id: job.id,
   reason: error instanceof Error ? error.message : 'unknown native error',
   code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
  });
 });
});
