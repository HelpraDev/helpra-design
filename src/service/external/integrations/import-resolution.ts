import type { z } from 'zod';
import path from 'node:path';
import { entryStat, hashBytes, isMissing } from '../../../project/paths.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { GitSeedResolution, pendingGitPublicationSchema } from '../../../contracts/external-integrations.js';
import type { SystemUiLibraries } from '../git/ui-library.js';
import { ensurePrivateDirectory, readPrivateFile, writePrivateFile } from '../private-storage.js';
import type { ExternalStore } from '../store.js';
import { recoverImportStages, type GitImportStage, type ImportJournal } from './import-journal.js';
import type { GitRequestAccess } from './profiles-http.js';
import { publicationPending } from './protocol.js';

type Receipt = Extract<ImportJournal, { kind: 'system' }>;
type Abandon = Extract<GitSeedResolution, { action: 'abandon' }>;

function releasedPath(root: string, { systemId, oid, expectedHead }: Abandon) {
  return path.join(root, '.git-abandoned', hashBytes(JSON.stringify([systemId, oid, expectedHead])).slice(7));
}

export async function abandonImport(stage: GitImportStage, clear?: () => Promise<void>, decision?: Abandon) {
  const record = await stage.record();
  if (record?.kind !== 'system' || !record.publication) throw publicationPending();
  await stage.prepare({ ...record, publication: { ...record.publication, phase: 'abandoning', abandonedHead: decision?.expectedHead } });
  await clear?.();
}

export async function completedAbandon(workspace: ProjectWorkspace, stage: GitImportStage, { publication, systemId }: Receipt) {
  if (publication?.abandonedHead === undefined) return;
  if (!await entryStat(stage.candidate)) {
    const target = await stage.target({ kind: 'system', systemId });
    const registrationOwner = workspace.designSystemRegistrationOwner(systemId);
    const location = await entryStat(target);
    if ((registrationOwner === undefined || registrationOwner === stage.id) && location?.isDirectory()) {
      const identity = await stage.identity(target).catch(error => {
        if (!isMissing(error)) throw error;
      });
      if (publication.rootIdentity === identity) await workspace.removeDesignSystem(systemId, { rootPath: target, registrationOwner });
    }
  }
  const filename = releasedPath(workspace.workspaceRoot, {
    action: 'abandon', target: 'import', systemId, oid: publication.uiOid, expectedHead: publication.abandonedHead,
  });
  await ensurePrivateDirectory(path.dirname(filename));
  await writePrivateFile(filename, 'abandoned');
}

export async function resolveImportSeed(ports: {
  workspace: ProjectWorkspace; store: ExternalStore; libraries?: SystemUiLibraries; access: GitRequestAccess;
  recover(stage: GitImportStage, record: Receipt): Promise<boolean>; clear(stage: GitImportStage): Promise<void>;
}, decision: GitSeedResolution) {
  if (decision.action === 'abandon' && decision.leavePublishedSeed) throw publicationPending();
  const { workspace, store, libraries, access, recover, clear } = ports;
  let resolved = false;
  await recoverImportStages(workspace.workspaceRoot, async (stage, record) => {
    if (resolved) return;
    if (record?.kind !== 'system' || record.systemId !== decision.systemId || record.publication?.uiOid !== decision.oid) return;
    const { publication, systemId } = record;
    const resolve = async () => {
      if (publication.phase === 'abandoning') {
        if (decision.action !== 'abandon' || decision.expectedHead !== publication.abandonedHead) throw publicationPending();
        await access.write(() => clear(stage));
      } else {
        if (decision.action === 'abandon') {
          if (await store.integration({ action: 'readSystemGitBinding', systemId }) ||
            await store.access({ action: 'readSystem', systemId }) ||
            !await entryStat(stage.candidate) && !publication.rootIdentity) throw publicationPending();
        }
        await recover(stage, record);
        await access.write(() => decision.action === 'abandon'
          ? abandonImport(stage, () => clear(stage), decision) : clear(stage));
      }
      resolved = true;
    };
    await (libraries ? libraries.withRepository(publication.destination, resolve) : resolve());
  });
  if (resolved) return;
  if (decision.action === 'abandon' && await readPrivateFile(releasedPath(workspace.workspaceRoot, decision), 16) === 'abandoned') return;
  throw publicationPending();
}

export async function listPendingImports(root: string) {
  const pending: z.infer<typeof pendingGitPublicationSchema>[] = [];
  await recoverImportStages(root, async (_stage, record) => {
    const publication = record?.kind === 'system' && record.publication;
    if (publication && record.kind === 'system') pending.push({
      target: 'import' as const, systemId: record.systemId, oid: publication.uiOid,
      destination: publication.destination, expectedOid: publication.expectedOid, phase: publication.phase ?? 'push_started',
    });
  });
  return pending;
}
