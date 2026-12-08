import path from 'node:path';
import { DesignError } from '../../../contracts/design-error.js';
import { systemSchema } from '../../../contracts/system.js';
import { requiresSameRepoUi, type SystemUiLibraryRef } from '../../../contracts/system-ui-library.js';
import { editDesignSystem, readDesignSystem, type DesignSystemFiles } from '../../../project/design-system-transaction.js';
import { atomicProjectWrite, hashBytes, jsonText, readProjectBytes } from '../../../project/paths.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import { designSystemTreeMembers, membersDigest } from '../../../publication/digests.js';
import { validateBrowserConfiguration } from '../../../system/browser-config.js';
import type { ExternalStore } from '../store.js';
import type { GitAutoTarget, SystemIncoming } from './auto-sync-protocol.js';
import { importRequiresLibrary } from './ui-library.js';
import { scopedGitTree } from './commit-object.js';
import { materializeGitSource } from './incoming.js';
import { isGitSourcePath, projectGitBytes } from './source-manifest.js';
import { remoteConflict, type GitTreeEntry, type RemoteRef } from './remote-ref.js';

type Ports = {
  workspace: ProjectWorkspace; store: ExternalStore; external: boolean;
  write<T>(task: () => Promise<T>): Promise<T>;
};

async function systemFiles(remote: RemoteRef, tree: ReadonlyMap<string, GitTreeEntry>, subdir: string, exclusions: string[]) {
  const entries = scopedGitTree(tree, subdir);
  const descriptor = entries.get('system.json');
  if (!descriptor || descriptor.size > 256 * 1024) throw remoteConflict();
  const system = systemSchema.parse(JSON.parse((await remote.blob(descriptor)).toString('utf8')));
  const ownPackage = system.uiLibrary?.kind === 'in_same_repo' ? system.uiLibrary.subdir : undefined;
  if (!subdir) for (const file of entries.keys()) {
    if ([...exclusions, ownPackage].some(folder => folder && file.startsWith(folder + '/'))) entries.delete(file);
  }
  return { entries, system };
}

export function selectIncomingLibrary(incoming: SystemUiLibraryRef | undefined, installed: SystemUiLibraryRef | undefined,
  configured: boolean, available: boolean): SystemUiLibraryRef | undefined {
  if (!configured) {
    if (incoming && incoming.kind !== 'in_same_repo' && !available) {
      if (importRequiresLibrary(incoming)) throw remoteConflict();
      return undefined;
    }
    return incoming;
  }
  if (!incoming || !importRequiresLibrary(incoming)) return installed;
  if (!installed || !available && installed.kind !== 'in_same_repo' || incoming.sourceId !== installed.sourceId ||
    incoming.packageName && incoming.packageName !== installed.packageName ||
    incoming.kind === 'in_same_repo' && installed.kind === 'in_same_repo' && incoming.subdir !== installed.subdir) {
    throw remoteConflict();
  }
  return installed.required ? installed : { ...installed, required: true };
}

async function verifyLegacyBaseline(remote: RemoteRef, target: GitAutoTarget, oid: string, files: DesignSystemFiles, exclusions: string[]) {
  const { entries } = await systemFiles(remote, await remote.historicalTree(oid), target.subdir, exclusions);
  const admitted = [...entries].filter(([name]) => isGitSourcePath(name));
  if (admitted.length !== files.members.size) throw remoteConflict();
  for (const [name, entry] of admitted) {
    const local = files.members.get(name);
    if (!local || local.hash !== hashBytes(projectGitBytes(await remote.blob(entry), 'plain'))) throw remoteConflict();
  }
}

export async function resumeSystemIncoming(ports: Pick<Ports, 'store' | 'workspace' | 'write'>, target: GitAutoTarget): Promise<boolean> {
  const { store, workspace } = ports;
  return ports.write(async () => {
    const receipt = await store.integration({ action: 'readSystemIncoming', systemId: target.targetId });
    if (!receipt) return false;
    const { committed, ...mutation } = receipt;
    if (receipt.version !== target.version || (committed ? receipt.oid : receipt.oldOid) !== target.oid) throw remoteConflict();
    if (committed) return true;
    if (receipt.uiDependencyRegistration && workspace.designSystemRegistration(receipt.systemId)?.identity !== receipt.uiDependencyRegistration) throw remoteConflict();
    const live = await readDesignSystem(workspace, receipt.systemId);
    if (live.revision === receipt.nextRevision) {
      if (!await store.integration({ action: 'finishSystemIncoming', ...mutation })) throw remoteConflict();
      return true;
    }
    if (live.revision !== receipt.baseRevision) throw remoteConflict();
    await store.integration({ action: 'discardSystemIncoming', systemId: receipt.systemId, oid: receipt.oid });
    return false;
  });
}

export async function applySystemIncoming(ports: Ports, target: GitAutoTarget, oid: string, remote: RemoteRef, directory: string,
  prepareUi: (reference?: SystemUiLibraryRef) => Promise<(() => Promise<void>) | undefined>) {
  const { workspace, store } = ports;
  const systemId = target.targetId;
  const oldOid = target.oid;
  if (!oldOid) throw remoteConflict();
  const baseline = await store.integration({ action: 'readIncomingBaseline', kind: 'system', targetId: systemId, version: target.version });
  if (!baseline || baseline.busy) throw remoteConflict();
  const registration = workspace.designSystemRegistration(systemId)?.identity;
  const existing = await readDesignSystem(workspace, systemId);
  const installed = existing.system.uiLibrary;
  const exclusions = await store.integration({ action: 'listUiExclusions', systemId });
  if (installed?.kind === 'in_same_repo') exclusions.push(installed.subdir);
  if (baseline.revision) {
    if (existing.revision !== baseline.revision) throw remoteConflict();
  } else await verifyLegacyBaseline(remote, target, oldOid, existing, exclusions);
  const { entries, system } = await systemFiles(remote, await remote.tree(oid), target.subdir, exclusions);
  if (system.id !== systemId) throw remoteConflict();
  const configured = (await store.integration({ action: 'readUiVersion', systemId })).version > 0;
  const source = configured ? installed : system.uiLibrary;
  const resolved = source && await workspace.sharedPackages.capture(source.sourceId, systemId);
  const available = Boolean(resolved && (!source?.packageName || resolved.packageName === source.packageName));
  const reference = selectIncomingLibrary(system.uiLibrary, installed, configured, available);
  const root = path.join(directory, 'system');
  await materializeGitSource(remote, entries, root);
  if (reference !== system.uiLibrary) await atomicProjectWrite(root, 'system.json', jsonText({ ...system, uiLibrary: reference }));
  await validateBrowserConfiguration(root, { ...system, uiLibrary: reference }, { mode: ports.external ? 'external' : 'local' });
  const afterCommit = await prepareUi(reference);
  const members = await designSystemTreeMembers(root);
  const changes = members.filter(file => file.hash !== existing.members.get(file.path)?.hash);
  const next = new Set(members.map(file => file.path));
  const receipt: SystemIncoming = { systemId, version: target.version, oldOid, oid,
    baseRevision: existing.revision, nextRevision: membersDigest(members), uiCachedOid: afterCommit ? oid : null,
    uiRequiresGitRepo: requiresSameRepoUi(reference), uiDependencyRegistration: registration,
    uiExclusions: [system.uiLibrary, installed, reference].flatMap(item => item?.kind === 'in_same_repo' ? [item.subdir] : []) };
  await ports.write(async () => {
    await editDesignSystem(workspace, { systemId, expectedRevision: existing.revision }, async files => {
      if (workspace.designSystemRegistration(systemId)?.identity !== registration) throw remoteConflict();
      for (const file of changes) files.set(file.path, await readProjectBytes(root, file.path, false, file.size));
      for (const file of files.members.keys()) if (!next.has(file)) files.set(file, null);
      if (!await store.integration({ action: 'prepareSystemIncoming', ...receipt, baseline: baseline.revision })) throw remoteConflict();
    });
    if (!await store.integration({ action: 'finishSystemIncoming', ...receipt })) {
      throw new DesignError('git_source_reconciliation', 'The saved design system update requires reconciliation.');
    }
  });
  return { oid, changed: receipt.baseRevision !== receipt.nextRevision, afterCommit };
}
