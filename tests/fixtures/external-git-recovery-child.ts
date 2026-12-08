import { once } from 'node:events';
import { connect } from 'node:net';
import { z } from 'zod';
import { DesignError } from '../../src/contracts/design-error.js';
import { externalOriginsSchema } from '../../src/contracts/external.js';
import { applyChangesInputSchema } from '../../src/contracts/project.js';
import { createExternalEditor } from '../../src/service/external/editor.js';
import type { SyncCommand } from '../../src/service/external/git/protocol.js';
import { openExternalStore } from '../../src/service/external/store.js';
import { gitSyncHost } from './external-sync-git.js';

export const recoveryFault = z.enum(['seal', 'receipt', 'commit', 'push', 'none']);
const requestSchema = z.strictObject({
  stateDir: z.string(), origins: externalOriginsSchema, port: z.number().int(), ca: z.string(),
  projectKey: z.uuid(), userId: z.uuid(), fault: recoveryFault, input: applyChangesInputSchema.optional(),
});

async function pause() {
  process.send?.('crash-point');
  await new Promise<never>(() => {});
}

async function main() {
  const [incoming] = await once(process, 'message');
  const { stateDir, origins, port, ca, projectKey, userId, fault, input } = requestSchema.parse(incoming);
  const store = await openExternalStore({ mode: 'external', stateDir, origins });
  const gitSync = store.gitSync.bind(store);
  store.gitSync = async <Action extends SyncCommand['action']>(command: SyncCommand & { action: Action }) => {
    if (fault === 'receipt' && command.action === 'finishIntent' || fault === 'push' && command.action === 'finishJob') await pause();
    const result = await gitSync<Action>(command);
    if (fault === 'seal' && command.action === 'sealIntent' || fault === 'commit' && command.action === 'recordCommit') await pause();
    return result;
  };
  const editor = await createExternalEditor({ store, stateDir, origins });
  editor.git.start({
    tls: { ca },
    async open(target, signal) {
      if (target.kind !== 'git' || target.hostname !== gitSyncHost || target.port !== 443) throw new Error('Unexpected Git fixture endpoint.');
      const socket = connect({ host: '127.0.0.1', port, signal });
      await once(socket, 'connect');
      return socket;
    },
  });
  process.send?.('ready');
  if (input) {
    const { workingCopyId, expectedRevision, operationId } = input;
    await editor.git.sources.apply({ projectKey, workingCopyId, actorId: userId, actorName: 'Recovery designer',
      actorKind: 'human', channel: 'http', expectedRevision, operationId, action: 'design_apply_changes', input,
    }, () => editor.workspace.applyFiles(input));
    process.send?.('saved');
  }
  await once(process, 'message');
  await editor.close();
  await store.close();
}

if (process.send) void main().catch(error => {
  process.send?.(error instanceof DesignError ? error.code : 'recovery-child-error');
  process.exitCode = 1;
  process.disconnect?.();
});
