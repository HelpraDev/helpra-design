import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { releaseVersionSchema, unverifiedUpdateSlot } from '../contracts/application-update.js';
import { DesignError } from '../contracts/design-error.js';
import { tryAcquireFileLease, type FileLeaseMode } from '../project/file-lease.js';
import { contained, entryStat, sameFilesystemPath, validateCanonicalDirectory } from '../project/paths.js';
import { directoryStrategy, type EntryIdentity, type VerifiedDirectory } from '../render/preview-cache-fs.js';
import { createPrivateFile, ensurePrivateDirectory, ensurePrivateFile, readPrivateFile,
  verifyPrivateDirectory, writePrivateFile } from './external/private-storage.js';

const updatesDirectoryName = 'application-updates';
const receiptFile = 'installation.json';
export const activeApplicationFile = 'active-version';
const decimal = z.string().regex(/^\d{1,20}$/u);
const inode = { dev: decimal, ino: decimal };
const receiptSchema = z.strictObject({ schemaVersion: z.literal(1), version: releaseVersionSchema, installId: z.uuid() });
const installIdentitySchema = receiptSchema.pick({ version: true, installId: true }).extend(inode);
export type InstallIdentity = z.infer<typeof installIdentitySchema>;
const directoryLocationSchema = z.strictObject({ directory: z.string().refine(path.isAbsolute), mount: decimal, ...inode });
type DirectoryLocation = z.infer<typeof directoryLocationSchema>;
export const updateHandoffSchema = z.strictObject({
  state: directoryLocationSchema, location: directoryLocationSchema, install: installIdentitySchema,
  selected: releaseVersionSchema.nullable(),
});
export type UpdateHandoff = z.infer<typeof updateHandoffSchema>;
type HandoffLocation = Pick<UpdateHandoff, 'state' | 'location'>;

export function updatesDirectory(stateDir: string): string { return path.join(stateDir, updatesDirectoryName); }

export function unverifiedSlot(): DesignError {
  return new DesignError('update_conflict', 'The application update slot could not be verified.', { reason: unverifiedUpdateSlot });
}

export function reportUpdateStorageCleanupFailure(): void {
  process.stderr.write('helpra_design_update_storage_cleanup_failed\n');
}

type Inode = Pick<EntryIdentity, 'dev' | 'ino'>;
function sameInode(a: Inode, b: Inode): boolean { return a.dev === b.dev && a.ino === b.ino; }

export function sameInstall(a: InstallIdentity | undefined, b: InstallIdentity): boolean {
  return a !== undefined && sameInode(a, b) && a.version === b.version && a.installId === b.installId;
}

function directoryLocation(directory: VerifiedDirectory): DirectoryLocation {
  const { dev, ino } = directory.stat;
  return { directory: directory.target, dev, ino, mount: directory.mount };
}

function sameDirectory(expected: DirectoryLocation, opened: VerifiedDirectory): boolean {
  return sameFilesystemPath(expected.directory, opened.target) && sameInode(expected, opened.stat) && expected.mount === opened.mount;
}

async function openState(stateDirectory: string, expected?: DirectoryLocation): Promise<VerifiedDirectory> {
  const canonical = await validateCanonicalDirectory(stateDirectory, { requireCanonical: true });
  const state = await directoryStrategy()(canonical);
  if (!expected || sameDirectory(expected, state)) return state;
  await state.close();
  throw unverifiedSlot();
}

export function openHandoffState(expected: DirectoryLocation): Promise<VerifiedDirectory> {
  return openState(expected.directory, expected);
}

function updateMember(name: string): string {
  if (releaseVersionSchema.safeParse(name).success ||
      /^\.install-[A-Za-z0-9]{6}$/u.test(name) ||
      (name.startsWith('.retired-') && z.uuidv4().safeParse(name.slice('.retired-'.length)).success)) return name;
  throw unverifiedSlot();
}

async function protectDarwinParents(directory: string): Promise<void> {
  const [{ default: koffi }, { posixAclVerifier }] = await Promise.all([import('koffi'), import('../render/preview-posix-acl.js')]);
  const verifyAcl = posixAclVerifier(koffi.load('/usr/lib/libSystem.B.dylib'), false);
  for (let current = directory; ; current = path.dirname(current)) {
    const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const stat = await handle.stat();
      const writable = (stat.mode & 0o022) !== 0;
      if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== process.geteuid?.()) ||
          (writable && (stat.mode & 0o1000) === 0)) throw unverifiedSlot();
      verifyAcl(handle.fd);
    } finally { await handle.close(); }
    if (path.dirname(current) === current) return;
  }
}

async function discardStagingTree(directory: VerifiedDirectory): Promise<void> {
  for (const name of await readdir(directory.address)) {
    await directory.verify();
    const filename = path.join(directory.address, name);
    const stat = await lstat(filename, { bigint: true });
    if (!stat.isDirectory()) {
      await unlink(filename);
      continue;
    }
    const child = await directory.openChild(path.join(directory.target, name), {
      dev: String(stat.dev), ino: String(stat.ino), changed: String(stat.ctimeNs),
    });
    try { await discardStagingTree(child); await child.verify(); await rmdir(filename); }
    finally { await child.close(); }
  }
}

export class UpdateStorage {
  private constructor(readonly state: VerifiedDirectory, private readonly root: VerifiedDirectory) {}

  static async open(stateDirectory: string, handoff?: HandoffLocation): Promise<UpdateStorage> {
    const state = await openState(stateDirectory, handoff?.state);
    try {
      const directory = updatesDirectory(state.target);
      const filename = path.join(state.address, updatesDirectoryName);
      if (process.platform === 'darwin') await protectDarwinParents(state.target);
      if (handoff) {
        if (!sameFilesystemPath(handoff.location.directory, directory)) throw unverifiedSlot();
        await verifyPrivateDirectory(filename);
      } else await ensurePrivateDirectory(filename);
      const root = await state.openChild(directory, undefined);
      if (!handoff || sameDirectory(handoff.location, root)) return new UpdateStorage(state, root);
      await root.close();
      throw unverifiedSlot();
    } catch (error) { await state.close(); throw error; }
  }

  get location(): DirectoryLocation { return directoryLocation(this.root); }

  get handoffLocation(): HandoffLocation { return { state: directoryLocation(this.state), location: this.location }; }

  async verify(): Promise<void> {
    await this.state.verify();
    await this.root.verify();
  }

  async close(): Promise<void> {
    try { await this.root.close(); }
    finally { await this.state.close(); }
  }

  private async lease(name: string, mode?: FileLeaseMode): Promise<(() => void) | undefined> {
    await this.verify();
    const filename = path.join(this.root.address, name);
    await ensurePrivateFile(filename);
    return tryAcquireFileLease(filename, mode);
  }

  installLease(): Promise<(() => void) | undefined> { return this.lease('install.lease'); }

  versionLease(version: string, mode: 'shared' | 'exclusive'): Promise<(() => void) | undefined> {
    return this.lease(`.in-use-${releaseVersionSchema.parse(version)}.lease`, mode);
  }

  async selected(): Promise<string | null> {
    await this.verify();
    const raw = await readPrivateFile(path.join(this.root.address, activeApplicationFile), 64);
    return raw === undefined ? null : releaseVersionSchema.parse(raw);
  }

  async inactiveSelection(version: string): Promise<string | null> {
    const slot = path.join(this.location.directory, releaseVersionSchema.parse(version));
    const selected = await this.selected();
    if (selected === version || contained(slot, await realpath(fileURLToPath(import.meta.url)))) throw unverifiedSlot();
    return selected;
  }

  async select(expected: InstallIdentity, previous: string | null): Promise<void> {
    if (!sameInstall(await this.readInstall(expected.version), expected) || await this.selected() !== previous) throw unverifiedSlot();
    let committed = false;
    try {
      await writePrivateFile(path.join(this.root.address, activeApplicationFile), expected.version, () => { committed = true; });
    } catch (error) {
      if (!committed) throw error;
      process.stderr.write('helpra_design_update_selection_cleanup_failed\n');
    }
  }

  async hasSlot(version: string): Promise<boolean> {
    await this.verify();
    return Boolean(await entryStat(path.join(this.root.address, releaseVersionSchema.parse(version))));
  }

  private async child(name: string, expected?: EntryIdentity): Promise<VerifiedDirectory> {
    await this.verify();
    return this.root.openChild(path.join(this.root.target, updateMember(name)), expected);
  }

  async readInstall(version: string): Promise<InstallIdentity | undefined> {
    if (!await this.hasSlot(version)) return;
    const directory = await this.child(version);
    try {
      const data = await readPrivateFile(path.join(directory.address, receiptFile), 512);
      if (data === undefined) return;
      const receipt = receiptSchema.parse(JSON.parse(data) as unknown);
      if (receipt.version !== version) throw unverifiedSlot();
      const { dev, ino } = directory.stat;
      return { version, installId: receipt.installId, dev, ino };
    } finally { await directory.close(); }
  }

  async createStaging(): Promise<VerifiedDirectory> {
    await this.verify();
    const staging = await mkdtemp(path.join(this.root.address, '.install-'));
    return this.child(path.basename(staging));
  }

  async receipt(staging: VerifiedDirectory, version: string): Promise<InstallIdentity> {
    await staging.verify();
    const installId = randomUUID();
    await createPrivateFile(path.join(staging.address, receiptFile), JSON.stringify({ schemaVersion: 1, version, installId }));
    const { dev, ino } = staging.stat;
    return { version, installId, dev, ino };
  }

  async discardStaging(staging: VerifiedDirectory, cacheOnly = false): Promise<void> {
    await this.verify();
    await staging.verify();
    const basename = updateMember(path.basename(staging.target));
    if (!basename.startsWith('.install-')) throw unverifiedSlot();
    const filename = path.join(staging.address, 'npm-cache');
    if (cacheOnly && !await entryStat(filename)) return;
    const directory = cacheOnly ? await staging.openChild(path.join(staging.target, 'npm-cache'), undefined) : staging;
    try {
      await discardStagingTree(directory);
      await directory.verify();
      await rmdir(cacheOnly ? filename : path.join(this.root.address, basename));
    } finally { if (cacheOnly) await directory.close(); }
  }

  private async move(directory: VerifiedDirectory, destination: string): Promise<void> {
    const source = updateMember(path.basename(directory.target));
    const target = updateMember(destination);
    if (!sameFilesystemPath(path.dirname(directory.target), this.root.target)) throw unverifiedSlot();
    if (process.platform === 'darwin') await protectDarwinParents(this.root.target);
    await this.verify();
    await directory.verify();
    const before = await entryStat(path.join(this.root.address, target));
    if (before) throw unverifiedSlot();
    // The Linux addresses share a verified open parent. On Windows use its normal rename.
    await rename(path.join(this.root.address, source), path.join(this.root.address, target));
  }

  /** The installer holds install.lease and the exclusive version lease. */
  async publish(staging: VerifiedDirectory, expected: InstallIdentity): Promise<InstallIdentity> {
    await this.inactiveSelection(expected.version);
    await this.move(staging, expected.version);
    const published = await this.readInstall(expected.version);
    if (!published || !sameInstall(published, expected)) throw unverifiedSlot();
    return published;
  }

  /** The caller holds install.lease and the exclusive version lease. */
  async retire(expected: InstallIdentity): Promise<void> {
    const source = await this.child(expected.version);
    try {
      if (!sameInode(source.stat, expected) || !sameInstall(await this.readInstall(expected.version), expected)) throw unverifiedSlot();
      await this.inactiveSelection(expected.version);
      // Retain the full tree and its receipt. Nested mounts are never traversed.
      await this.move(source, `.retired-${randomUUID()}`);
    } finally { await source.close(); }
  }
}

export function openHandoffStorage(handoff: HandoffLocation): Promise<UpdateStorage> {
  return UpdateStorage.open(handoff.state.directory, handoff);
}
