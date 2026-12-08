import { DesignError } from '../../../contracts/design-error.js';
import type { SnapshotReader } from '../../../contracts/project-read.types.js';
import { hashBytes, isDesignSystemPath } from '../../../project/paths.js';
import type { ProjectWorkspace } from '../../../project/workspace.js';
import type { ExternalStore } from '../store.js';
import { projectManifestFile, type ImportChoices, type ImportEntry, type ImportFields } from './import-baseline.js';
import { changedImportChoices, importFields, pickImportChoices, readImportChoices, savedImportChoices } from './incoming-normalization.js';
import type { ImportReceipt, SyncBinding } from './protocol.js';
import { remoteConflict, type RemoteRef } from './remote-ref.js';

const lockPath = 'design.lock.json';
const metadataPaths = [projectManifestFile, lockPath] as const;

function missingReceiptSnapshot(error: unknown): never {
  if (error instanceof DesignError && error.code === 'snapshot_unavailable') throw remoteConflict();
  throw error;
}

async function verifiedMetadata(snapshot: SnapshotReader) {
  return new Map(await Promise.all(metadataPaths.map(async path => {
    const hash = snapshot.members.get(path)?.hash;
    if (!hash) throw remoteConflict();
    const bytes = await snapshot.readBytes(path).catch(missingReceiptSnapshot);
    if (hashBytes(bytes) !== hash) throw remoteConflict();
    return [path, { hash, bytes, choices: readImportChoices(path, bytes) }] as const;
  })));
}

type Metadata = Awaited<ReturnType<typeof verifiedMetadata>>;

async function receiptSnapshot(reader: SnapshotReader) {
  return { reader, metadata: await verifiedMetadata(reader) };
}

type ReceiptSnapshot = Awaited<ReturnType<typeof receiptSnapshot>>;

function metadataAt(metadata: Metadata, path: ImportEntry['path']) {
  const value = metadata.get(path);
  if (!value) throw remoteConflict();
  return value;
}

function verifyMetadataTransition(receipt: ImportReceipt, before: Metadata, after: Metadata) {
  for (const path of metadataPaths) {
    const oldHash = metadataAt(before, path).hash;
    const newHash = metadataAt(after, path).hash;
    const file = receipt.files.find(item => item.path === path);
    if (file ? file.beforeHash !== oldHash || file.afterHash !== newHash || file.snapshotHash !== newHash : oldHash !== newHash) {
      throw remoteConflict();
    }
  }
}

function verifySharedCatalogGap(before: ReceiptSnapshot, after: ReceiptSnapshot) {
  if (!metadataAt(before.metadata, projectManifestFile).choices.designSystemRef) throw remoteConflict();
  for (const path of metadataPaths) {
    if (metadataAt(before.metadata, path).hash !== metadataAt(after.metadata, path).hash) throw remoteConflict();
  }
  const owned = ({ reader }: ReceiptSnapshot) => reader.record.files.filter(file => !isDesignSystemPath(file.path));
  const files = owned(before);
  if (files.length !== owned(after).length || files.some(file => after.reader.members.get(file.path)?.hash !== file.hash)) {
    throw remoteConflict();
  }
}

function isIncomingNoOp(receipt: ImportReceipt) {
  return receipt.empty && receipt.baseOid === null && receipt.beforeRevision === receipt.resultRevision;
}

export async function recoverLegacyImportEntry({ store, workspace, workingCopyId, binding, remote, entry, local, localHash, remoteBytes }: {
  store: ExternalStore; workspace: ProjectWorkspace; workingCopyId: string; binding: SyncBinding; remote: RemoteRef;
  entry: ImportEntry; local: SnapshotReader; localHash: string; remoteBytes: Uint8Array;
}): Promise<{ entry: ImportEntry; selectedLock?: ImportEntry }> {
  const { projectKey, version, subdir, expectedRemoteOid, syncedRevision } = binding;
  if (!syncedRevision) throw remoteConflict();
  const query = { action: 'readImportReceiptHistory' as const, projectKey, version, workingCopyId, path: entry.path,
    oid: expectedRemoteOid, revision: syncedRevision, beforeHash: entry.localHash, localHash };
  const history = await store.gitSync(query);
  if (!history) throw remoteConflict();
  const open = async (revision: string) => receiptSnapshot(await workspace.openCanonicalSnapshot(workingCopyId, revision,
    { requireSaved: true }).catch(missingReceiptSnapshot));
  let { origin, successors } = history;
  const at = (oid: string) => oid === expectedRemoteOid ? remoteBytes : remote.projectMetadata(oid, subdir, entry.path);
  const published = await at(origin.oid);
  const acknowledgedHash = isIncomingNoOp(origin) ? entry.localHash : origin.files.find(file => file.path === entry.path)?.afterHash;
  if (!published || hashBytes(published) !== acknowledgedHash) throw remoteConflict();

  let original: Uint8Array | undefined;
  if (origin.baseOid) {
    const base = await at(origin.baseOid);
    if (!base) throw remoteConflict();
    const baseHash = hashBytes(base);
    if (baseHash === entry.remoteHash) original = base;
    else {
      if (baseHash !== entry.localHash) throw remoteConflict();
      // A matching Git blob alone cannot explain the changed base. Recover the
      // applied no-op and all acknowledgments up to this exact publication base.
      const prefix = await store.gitSync({ ...query, oid: origin.baseOid, beforeSequence: origin.sequence, localHash: entry.localHash });
      if (!prefix || !isIncomingNoOp(prefix.origin)) throw remoteConflict();
      const pinned = prefix.origin.oid === origin.baseOid ? base : await at(prefix.origin.oid);
      if (!pinned || hashBytes(pinned) !== entry.localHash) throw remoteConflict();
      successors = [...prefix.successors, origin, ...successors];
      origin = prefix.origin;
    }
  }
  const converged = isIncomingNoOp(origin);
  // A genuine no-op can acknowledge a revision before any snapshot was saved.
  let before = converged && !successors.length && local.record.contentRevision === origin.beforeRevision
    ? await receiptSnapshot(local) : await open(origin.beforeRevision);
  const initial = metadataAt(before.metadata, entry.path);
  if (initial.hash !== entry.localHash) throw remoteConflict();
  let fields: ImportFields = entry.path === projectManifestFile ? ['name', 'designSystemRef'] : ['designSystem'];
  if (original) fields = importFields(entry.path, original, initial.bytes);
  let choices = initial.choices;
  let selectedLock: ImportChoices | undefined;
  for (const receipt of [origin, ...successors]) {
    if (before.reader.record.contentRevision !== receipt.beforeRevision) {
      const next = await open(receipt.beforeRevision);
      verifySharedCatalogGap(before, next);
      before = next;
    }
    const after = receipt.beforeRevision === receipt.resultRevision ? before : await open(receipt.resultRevision);
    verifyMetadataTransition(receipt, before.metadata, after.metadata);
    if (receipt.baseOid) {
      const next = metadataAt(after.metadata, entry.path).choices;
      const changed = changedImportChoices(metadataAt(before.metadata, entry.path).choices, next);
      if (changed.includes('designSystemRef') && !fields.includes('designSystemRef')) fields.push('designSystemRef');
      choices = { ...choices, ...pickImportChoices(changed, next) };
      const lock = metadataAt(after.metadata, lockPath).choices;
      if (changed.includes('designSystemRef') || (selectedLock &&
          changedImportChoices(metadataAt(before.metadata, lockPath).choices, lock).includes('designSystem'))) selectedLock = lock;
    }
    before = after;
  }
  if (converged && local.record.contentRevision !== before.reader.record.contentRevision) {
    verifySharedCatalogGap(before, await open(local.record.contentRevision));
  }
  const current = metadataAt(before.metadata, entry.path);
  if (current.hash !== localHash) throw remoteConflict();
  const recovered = { ...entry, localHash, remoteHash: hashBytes(remoteBytes), fields,
    choices: savedImportChoices(fields, choices, current.choices) };
  if (!selectedLock) return { entry: recovered };
  if (selectedLock.designSystem && selectedLock.designSystem.systemId !== choices.designSystemRef?.systemId) throw remoteConflict();

  const lock = metadataAt(before.metadata, lockPath);
  const pinned = await remote.projectMetadata(expectedRemoteOid, subdir, lockPath);
  const pinnedHash = pinned && hashBytes(pinned);
  if (!pinnedHash || local.members.get(lockPath)?.hash !== lock.hash || pinnedHash !== lock.hash && !binding.importBaseline.some(pair =>
    pair.path === lockPath && pair.localHash === lock.hash && pair.remoteHash === pinnedHash)) throw remoteConflict();
  return { entry: recovered, selectedLock: { path: lockPath, localHash: lock.hash, remoteHash: pinnedHash,
    fields: ['designSystem'], choices: savedImportChoices(['designSystem'], selectedLock, lock.choices) } };
}
