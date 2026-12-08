import { DesignError } from '../../../contracts/design-error.js';
import { gitSystemCreationPending } from '../../../contracts/external-integrations.js';
import { open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { entryStat, hashBytes, replaceFile } from '../../../project/paths.js';
import type { RemoteRef } from '../git/remote-ref.js';
import { ensurePrivateDirectory, syncDirectory } from '../private-storage.js';
import type { ExternalStore } from '../store.js';
import { serializeGitImport } from './import-journal.js';
import { publicationPending } from './protocol.js';

const preparedRef = 'refs/helpra/first-system-publication';
const bundlePattern = /^[a-f0-9]{64}\.bundle(?:\.pending)?$/u;
const bundleDirectory = (workspaceRoot: string) => path.join(workspaceRoot, '.git-initial-publications');
const bundleName = (systemId: string) => hashBytes(systemId).slice('sha256:'.length) + '.bundle';

export async function requireResolvedSystemPublication(store: ExternalStore, systemId: string) {
  const source = await store.integration({ action: 'readInitialSource', kind: 'system', targetId: systemId });
  if (source?.preparedOid) throw publicationPending();
  if (await store.integration({ action: 'hasSystemReservation', systemId })) {
    throw new DesignError(gitSystemCreationPending.code, gitSystemCreationPending.message);
  }
}

// Keep only the objects needed to resume the exact commit if receive-pack
// loses its response. The fetched base is available again during retry.
export class PreparedSystemPublication {
  private readonly directory: string;
  private readonly bundle: string;
  constructor(workspaceRoot: string, systemId: string) {
    this.directory = bundleDirectory(workspaceRoot);
    this.bundle = path.join(this.directory, bundleName(systemId));
  }

  async save(remote: RemoteRef, oid: string, parent: string | null) {
    await ensurePrivateDirectory(this.directory);
    const pending = this.bundle + '.pending';
    await rm(pending, { force: true });
    try {
      await remote.git.text(['update-ref', preparedRef, oid]);
      await remote.git.text(['bundle', 'create', pending, preparedRef, ...(parent ? ['^' + parent] : [])]);
      const file = await open(pending, 'r+');
      try { await file.sync(); } finally { await file.close(); }
      await replaceFile(pending, this.bundle);
      await syncDirectory(this.directory);
    } finally { await rm(pending, { force: true }); }
  }

  async restore(remote: RemoteRef, oid: string) {
    const bundle = await entryStat(this.bundle);
    if (!bundle) return false;
    if (!bundle.isFile()) throw publicationPending();
    await ensurePrivateDirectory(this.directory);
    if (await remote.git.text(['bundle', 'list-heads', this.bundle, preparedRef]) !== oid + ' ' + preparedRef) throw publicationPending();
    await remote.git.text(['bundle', 'unbundle', this.bundle, preparedRef]);
    return true;
  }

  async clear() {
    await rm(this.bundle, { force: true });
  }
}

export function recoverPreparedSystemPublications(store: ExternalStore, workspaceRoot: string) {
  return serializeGitImport(workspaceRoot, async () => {
    const directory = bundleDirectory(workspaceRoot);
    if (!await entryStat(directory)) return;
    await ensurePrivateDirectory(directory);
    const entries = await readdir(directory);
    if (!entries.length) return;
    const prepared = new Set((await store.integration({ action: 'listPreparedSystemPublications' })).map(bundleName));
    for (const name of entries) {
      if (bundlePattern.test(name) && !prepared.has(name)) await rm(path.join(directory, name), { force: true });
    }
  });
}
