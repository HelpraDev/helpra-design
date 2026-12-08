import { isDeepStrictEqual } from 'node:util';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { hashBytes } from '../../../project/paths.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { ExternalStore } from '../store.js';
import { projectManifestFile, type ImportBaseline, type ImportEntry, type ImportFields } from './import-baseline.js';
import { readSnapshotTopology } from '../../../project/snapshot-topology.js';
import { changedImportChoices, importFields, pickImportChoices, readImportChoices, savedImportChoices } from './incoming-normalization.js';
import { recoverLegacyImportEntry } from './legacy-import-recovery.js';
import type { GitJob, SyncBinding } from './protocol.js';
import { remoteConflict, type RemoteRef } from './remote-ref.js';

export async function resolveImportBaseline({ store, workspace, workingCopyId, binding, local, remote }: {
  store: ExternalStore; workspace: ProjectWorkspace; workingCopyId: string; binding: SyncBinding;
  local: SnapshotReader; remote: RemoteRef;
}): Promise<ImportBaseline> {
  const { subdir, expectedRemoteOid } = binding;
  const resolved: ImportBaseline = [];
  let selectedLock: ImportEntry | undefined;
  for (const entry of binding.importBaseline) {
    const localHash = local.members.get(entry.path)?.hash;
    if (!localHash) throw remoteConflict();
    if (entry.fields) {
      if (localHash !== entry.localHash) throw remoteConflict();
      resolved.push(entry);
      continue;
    }
    const remoteBytes = await remote.projectMetadata(expectedRemoteOid, subdir, entry.path);
    if (!remoteBytes) throw remoteConflict();
    const remoteHash = hashBytes(remoteBytes);
    if (localHash === entry.localHash && remoteHash === entry.remoteHash) {
      resolved.push({ ...entry, fields: importFields(entry.path, remoteBytes, await local.readBytes(entry.path)) });
      continue;
    }
    if (remoteHash !== localHash) throw remoteConflict();
    const result = await recoverLegacyImportEntry({ store, workspace, workingCopyId, binding, remote, entry, local, localHash, remoteBytes });
    selectedLock ??= result.selectedLock;
    resolved.push(result.entry);
  }
  return selectedLock ? [...resolved.filter(entry => entry.path !== 'design.lock.json'), selectedLock] : resolved;
}

export async function acknowledgedImportBaseline(remote: RemoteRef, job: GitJob, workspace: ProjectWorkspace, store: ExternalStore,
  after: SnapshotReader) {
  const { workingCopyId, baseRevision, initialSnapshotRevision } = job.intent;
  if (initialSnapshotRevision) return;
  const changed = new Map(job.manifest.map(file => [file.path, file]));
  const legacy = job.binding.importBaseline.some(entry => !entry.fields);
  const before = legacy || changed.has(projectManifestFile) || job.binding.importBaseline.some(entry => entry.choices && changed.has(entry.path))
    ? await workspace.openCanonicalSnapshot(workingCopyId, baseRevision, { requireSaved: true }) : undefined;
  // Older queued jobs lack the action marker. Only a Studio system selection
  // could change this reference in the frozen outbound manifest.
  const selectsDesignSystem = job.intent.selectsDesignSystem || before && changed.has(projectManifestFile) &&
    !isDeepStrictEqual((await readSnapshotTopology(after)).manifest.designSystemRef,
      (await readSnapshotTopology(before)).manifest.designSystemRef);
  const resolved = legacy && before ? await resolveImportBaseline({ store, workspace, workingCopyId, remote, binding: job.binding, local: before })
    : job.binding.importBaseline;
  const entries = new Map(resolved.map(entry => [entry.path, entry]));
  const selection = new Map<ImportEntry['path'], ImportFields[number]>();
  if (selectsDesignSystem) {
    selection.set(projectManifestFile, 'designSystemRef');
    selection.set('design.lock.json', 'designSystem');
  }
  for (const path of new Set([...entries.keys(), ...selection.keys()])) {
    const file = changed.get(path);
    const selected = selection.get(path);
    if (!file && !selected) continue;
    const entry = entries.get(path);
    const localHash = after.members.get(path)?.hash;
    if (!localHash) throw remoteConflict();
    const fields = new Set(entry?.fields);
    if (selected) fields.add(selected);
    let remoteHash = file?.afterHash ?? entry?.remoteHash;
    if (!remoteHash) {
      const bytes = await remote.projectMetadata(job.baseOid, job.binding.subdir, path);
      if (!bytes) throw remoteConflict();
      remoteHash = hashBytes(bytes);
    }
    let choices = entry?.choices;
    if (choices && before) {
      const current = readImportChoices(path, await after.readBytes(path));
      const original = readImportChoices(path, await before.readBytes(path));
      const updates = changedImportChoices(original, current);
      if (selected) updates.push(selected);
      choices = savedImportChoices([...fields], { ...current, ...choices, ...pickImportChoices(updates, current) }, current);
    }
    entries.set(path, { path, fields: [...fields], localHash, remoteHash, choices });
  }
  return [...entries.values()];
}
