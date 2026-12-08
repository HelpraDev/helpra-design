import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import type { SystemUiLibraryRef } from '../../../contracts/system-ui-library.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { ExternalStore } from '../store.js';
import type { SourceIntents } from './source-intents.js';
import type { GitAutoTarget } from './auto-sync-protocol.js';
import { incomingChanges } from './incoming.js';
import { verifyIncomingProjectSource } from './project-incoming-baseline.js';
import { resolveImportBaseline } from './project-import-baseline.js';
import { applySystemIncoming } from './system-incoming.js';
import { remoteConflict, type RemoteRef } from './remote-ref.js';

export async function applyIncomingSource(ports: {
  workspace: ProjectWorkspace; store: ExternalStore; external: boolean; sources: SourceIntents;
  write<T>(task: () => Promise<T>): Promise<T>;
}, target: GitAutoTarget, oid: string, remote: RemoteRef, scratch: string,
  prepareUi?: (reference?: SystemUiLibraryRef) => Promise<(() => Promise<void>) | undefined>) {
  const { workspace, store } = ports;
  const query = { kind: target.kind, targetId: target.targetId, version: target.version };
  const oldOid = target.oid;
  if (!oldOid) throw remoteConflict();
  const baseline = await store.integration({ action: 'readIncomingBaseline', ...query });
  if (!baseline || baseline.busy) throw remoteConflict();
  const revision = baseline.revision;
  const directory = await mkdtemp(path.join(scratch, 'apply-'));
  const guard = async () => {
    const current = await store.integration({ action: 'readIncomingBaseline', ...query });
    if (!current || current.busy || current.revision !== revision) throw remoteConflict();
  };
  try {
    if (target.kind === 'project' && baseline.workingCopyId) {
      const id = baseline.workingCopyId;
      const liveRevision = (await workspace.revision(id)).contentRevision;
      const local = await workspace.openCanonicalSnapshot(id, liveRevision);
      const designSystemRoot = await workspace.resolveDesignSystemRoot(id);
      const destination = await store.gitSync({ action: 'readDestination', projectKey: target.targetId });
      if (!destination || destination.binding.expectedRemoteOid !== oldOid || destination.binding.version !== target.version) throw remoteConflict();
      const { binding } = destination;
      await verifyIncomingProjectSource({ workspace, workingCopyId: id, binding, local, remote, directory, designSystemRoot });
      const imported = await resolveImportBaseline({ store, workspace, workingCopyId: id, binding, local, remote });
      const visibility = async () => ports.external
        ? (await store.workflow({ action: 'visibility', workingCopyId: id }))?.hidden.map(item => item.entityId).sort() ?? [] : [];
      const hidden = await visibility();
      const { changes, importBaseline } = await incomingChanges(remote, oid, target.subdir, directory, local, designSystemRoot,
        new Set(hidden), imported);
      await ports.write(async () => {
        await guard();
        if ((await workspace.revision(id)).contentRevision !== liveRevision) throw remoteConflict();
        if (JSON.stringify(await visibility()) !== JSON.stringify(hidden)) throw remoteConflict();
        await ports.sources.apply({ projectKey: target.targetId, workingCopyId: id, actorId: null,
          actorName: 'Git', actorKind: 'agent', channel: 'http', action: 'git_import',
          input: { oid, version: target.version }, expectedRevision: liveRevision, incomingOid: oid, incomingBaseline: importBaseline },
        operationId => changes.length ? workspace.applyFiles({ workingCopyId: id, expectedRevision: liveRevision,
          operationId, changeScope: { kind: 'project' }, changes }) : Promise.resolve({ contentRevision: liveRevision }));
      });
      return { oid, changed: changes.length > 0 };
    }
    if (target.kind !== 'system' || !prepareUi) throw remoteConflict();
    return await applySystemIncoming(ports, target, oid, remote, directory, prepareUi);
  } catch (error) {
    if (error instanceof DesignError) throw error;
    throw new DesignError('git_source_paths', 'The incoming Git snapshot could not be validated.');
  } finally { await rm(directory, { recursive: true, force: true }); }
}
