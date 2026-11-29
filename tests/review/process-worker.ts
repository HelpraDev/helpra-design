import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { setup } from './fixture.js';

const root = process.argv[2];
const threadId = process.argv[3];
const mode = process.argv[4];
if (!root || !threadId) throw new Error('Worker requires owned fixture root and thread');
const f = await setup();
f.setRoot(root);
if (mode === 'hold') {
  await f.service.acquireMutationLease('wc_one');
  process.send?.({ type: 'ready', scratchRoot: f.root });
  await once(process, 'message');
} else {
  process.send?.({ type: 'ready', scratchRoot: f.root });
  await once(process, 'message');
  try {
    const thread = await f.service.replyThread({ workingCopyId: 'wc_one', threadId, expectedThreadVersion: 1, body: 'Concurrent process reply' }, 'agent');
    process.send?.({ type: 'result', ok: true, version: thread.threadVersion });
  } catch (error) {
    process.send?.({ type: 'result', ok: false, code: error instanceof Error && 'code' in error ? error.code : 'unexpected' });
  }
}
await rm(f.root, { recursive: true, force: true });
process.disconnect?.();
