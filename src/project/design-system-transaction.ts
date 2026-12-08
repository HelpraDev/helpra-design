import path from 'node:path';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import type { DesignSystemMutation } from '../contracts/design-system-lifecycle.js';
import { systemSchema, type System } from '../contracts/system.js';
import { designSystemTreeMembers, membersDigest, type AdmitTreeMember, type DigestMember } from '../publication/digests.js';
import { acquireSourceLock } from './locks.js';
import { designSystemJournal } from './design-system-journal.js';
import { assertRelativePath, atomicProjectWrite, hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, readProjectFile, resolveProjectPath, validateCanonicalDirectory } from './paths.js';
import { serializeSourceWrite } from './transactions.js';
import type { ProjectWorkspace } from './workspace.js';

export function dsRelativePath(file: string): string {
  const relative = file.startsWith('design-system/') ? file.slice('design-system/'.length) : file;
  assertRelativePath(relative);
  if (isForbiddenSourcePath(relative)) throw new DesignError('forbidden_path', 'Private design system path');
  return relative;
}

export async function managedDirectory(root: string, relative: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const canonical = await validateCanonicalDirectory(root);
  const directory = await resolveProjectPath(canonical, relative, { createParents: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return validateCanonicalDirectory(directory);
}

export function parseSystemJson(text: string): System {
  try {
    return systemSchema.parse(JSON.parse(text));
  } catch {
    throw new DesignError('invalid_input', 'Design system descriptor is invalid');
  }
}

export function decodeDesignSystemText(bytes: Uint8Array, file: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new DesignError('invalid_input', 'Design system text must be valid UTF-8', { path: file });
  }
}

export class DesignSystemFiles {
  readonly changes = new Map<string, string | Buffer | null>();
  readonly members: Map<string, DigestMember>;
  readonly revision: string;

  constructor(readonly root: string, readonly system: System, members: DigestMember[]) {
    this.revision = membersDigest(members);
    this.members = new Map(members.map(member => [member.path, member]));
  }

  async text(file: string): Promise<string | undefined> {
    const relative = dsRelativePath(file);
    if (this.changes.has(relative)) {
      const content = this.changes.get(relative);
      return Buffer.isBuffer(content) ? decodeDesignSystemText(content, relative) : content ?? undefined;
    }
    await validateCanonicalDirectory(this.root, { requireCanonical: true });
    const member = this.members.get(relative);
    if (!member) {
      // Check rejected symlinks and directories even when the inventory lacks a member.
      const dest = await resolveProjectPath(this.root, relative);
      if (await lstat(dest).catch(error => { if (!isMissing(error)) throw error; })) throw new DesignError('forbidden_path', 'Expected an ordinary design system file');
      return undefined;
    }
    const bytes = await readProjectBytes(this.root, relative, false, member.size);
    if (hashBytes(bytes) !== member.hash) throw new DesignError('source_conflict', 'Design system file changed during reading');
    return decodeDesignSystemText(bytes, relative);
  }

  set(file: string, content: string | Buffer | null): void {
    this.changes.set(dsRelativePath(file), content);
  }

  paths(): string[] {
    return [...new Set([...this.members.keys(), ...this.changes.keys()])].filter(file => this.changes.get(file) !== null);
  }
}

async function registeredRoot(workspace: ProjectWorkspace, systemId: string): Promise<string> {
  return validateCanonicalDirectory(workspace.designSystemRoot(systemId), { requireCanonical: true });
}

type SystemInventoryLimits = {
  descriptorBytes?: number;
  admit?: AdmitTreeMember;
  checkConfiguration?: (system: System, members: ReadonlyMap<string, number>) => void;
};

async function snapshotAt(root: string, systemId: string, limits?: SystemInventoryLimits): Promise<DesignSystemFiles> {
  let preflight: { system: System; hash: string } | undefined;
  const members = await designSystemTreeMembers(root, limits && {
    admit: limits.admit,
    async checkInventory(inventory) {
      if (!limits.checkConfiguration && limits.descriptorBytes === undefined) return;
      const size = inventory.get('system.json');
      if (size === undefined) throw new DesignError('missing_reference', 'Design system descriptor is unavailable');
      preflight = await readProjectFile(root, 'system.json', {
        requireCanonicalRoot: true, expectedSize: size, maxBytes: limits.descriptorBytes,
      }, bytes => ({ system: parseSystemJson(bytes.toString('utf8')), hash: hashBytes(bytes) }));
      limits.checkConfiguration?.(preflight.system, inventory);
    },
  });
  const descriptor = members.find(member => member.path === 'system.json');
  if (!descriptor) throw new DesignError('missing_reference', 'Design system descriptor is unavailable');
  let system: System;
  if (preflight) {
    if (preflight.hash !== descriptor.hash) throw new DesignError('source_conflict', 'Design system changed during inventory');
    system = preflight.system;
  } else {
    const bytes = await readProjectBytes(root, 'system.json', false, descriptor.size);
    if (hashBytes(bytes) !== descriptor.hash) throw new DesignError('source_conflict', 'Design system changed during reading');
    system = parseSystemJson(bytes.toString('utf8'));
  }
  if (system.id !== systemId) throw new DesignError('source_conflict', 'Design system ID changed');
  return new DesignSystemFiles(root, system, members);
}

export async function readDesignSystem(workspace: ProjectWorkspace, systemId: string, limits?: SystemInventoryLimits): Promise<DesignSystemFiles> {
  const root = await registeredRoot(workspace, systemId);
  return withDesignSystemLock(workspace, root, () => snapshotAt(root, systemId, limits));
}

async function commit(files: DesignSystemFiles, workspace: ProjectWorkspace): Promise<DesignSystemMutation> {
  await validateCanonicalDirectory(files.root, { requireCanonical: true });
  const modified = [...files.changes].filter(([file, content]) => content === null
    ? files.members.has(file)
    : files.members.get(file)?.hash !== hashBytes(content));
  const original = new Map<string, Buffer>();
  const next = new Map(files.members);
  for (const [file, content] of modified) {
    const member = files.members.get(file);
    if (member) {
      const bytes = await readProjectBytes(files.root, file, false, member.size);
      if (hashBytes(bytes) !== member.hash) throw new DesignError('source_conflict', 'A design system file changed before committing');
      original.set(file, bytes);
    }
    await resolveProjectPath(files.root, file);
    if (content === null) next.delete(file);
    else next.set(file, { path: file, hash: hashBytes(content), size: Buffer.byteLength(content) });
  }
  if (membersDigest(await designSystemTreeMembers(files.root)) !== files.revision) {
    throw new DesignError('source_conflict', 'Design system files changed before committing');
  }
  if (modified.length) {
    const journal = designSystemJournal(await managedDirectory(workspace.stateDir, 'ds-journals'), files.root);
    await journal.start(modified.map(([file]) => ({
      path: file, before: original.get(file)?.toString('base64') ?? null, afterHash: next.get(file)?.hash ?? null,
    })));
    try {
      for (const [file, content] of modified) {
        if (content === null) await unlink(await resolveProjectPath(files.root, file));
        else await atomicProjectWrite(files.root, file, content);
      }
    } catch (error) {
      await journal.recover(true);
      throw error;
    }
    await journal.clear();
  }
  workspace.invalidateDesignSystemCache(files.root);
  const revision = membersDigest([...next.values()]);
  return { systemId: files.system.id, previousRevision: files.revision, contentRevision: revision, systemDigest: revision,
    changedPaths: modified.map(([file]) => `design-system/${file}`) };
}

export async function withDesignSystemLock<T>(
  workspace: ProjectWorkspace, root: string, work: () => Promise<T>,
): Promise<T> {
  const lockDir = await managedDirectory(workspace.stateDir, 'ds-locks');
  return serializeSourceWrite(root, async () => {
    const release = await acquireSourceLock(lockDir, `ds-${hashBytes(root).slice(7, 39)}.lock`);
    try {
      await validateCanonicalDirectory(root, { requireCanonical: true });
      await designSystemJournal(await managedDirectory(workspace.stateDir, 'ds-journals'), root).recover();
      return await work();
    }
    finally { await release(); }
  });
}

export async function editDesignSystem<T>(
  workspace: ProjectWorkspace, input: { systemId: string; expectedRevision: string },
  stage: (files: DesignSystemFiles) => Promise<T>,
  settled?: (value: T) => Promise<void>,
): Promise<DesignSystemMutation & { value: T }> {
  const root = await registeredRoot(workspace, input.systemId);
  return withDesignSystemLock(workspace, root, async () => {
    const files = await snapshotAt(await registeredRoot(workspace, input.systemId), input.systemId);
    if (path.relative(root, files.root) || files.revision !== input.expectedRevision) {
      throw new DesignError('source_conflict', 'Design system files changed before editing', { currentRevision: files.revision });
    }
    const value = await stage(files);
    const result = await commit(files, workspace);
    await settled?.(value);
    return { ...result, value };
  });
}
