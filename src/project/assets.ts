import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { MAX_ASSET_BYTES, type deleteAssetInputSchema, type listAssetsInputSchema, type uploadAssetInputSchema } from '../contracts/assets.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { manifestSchema } from '../contracts/project.js';
import { designSystemTreeMembers, membersDigest, type DigestMember } from '../publication/digests.js';
import { collectRenderClosure } from '../render/inputs.js';
import { acquireSourceLock } from './locks.js';
import { readDescriptor, readSnapshotTopology } from './snapshot-topology.js';
import { atomicProjectWrite, hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath, validateCanonicalDirectory } from './paths.js';
import { serializeSourceWrite } from './transactions.js';
import type { ProjectWorkspace } from './workspace.js';

const mimeByExtension: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const referencesAsset = (owner: string, asset: string, source: string) =>
  source.includes(asset) || source.includes(path.posix.relative(path.posix.dirname(owner), asset)) || source.includes(path.posix.basename(asset));

function validateSvg(bytes: Buffer) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  if (!/^<svg(?:\s|>)/i.test(source) || /<!|<\?|&(?!(?:amp|lt|gt|quot|apos);)|\\/i.test(source)) {
    throw new DesignError('invalid_input', 'SVG must be a standalone static image');
  }
  const safe = (node: DefaultTreeAdapterTypes.Node): boolean => {
    if ('tagName' in node) {
      if (/^(?:script|style|foreignObject|iframe|object|embed|link|image|feImage|a|animate\w*|set|audio|video)$/i.test(node.tagName)) return false;
      for (const attr of node.attrs) {
        if (/^on|^(?:src|base)$/i.test(attr.name) || attr.name === 'href' && !/^#[\w.-]+$/.test(attr.value)
          || /(?:javascript:|@import|url\(\s*['"]?(?!#))/i.test(attr.value)) return false;
      }
    }
    return !('childNodes' in node) || node.childNodes.every(safe);
  };
  if (!safe(parseFragment(source))) throw new DesignError('invalid_input', 'SVG contains active content or external references');
}

async function validateAsset(bytes: Buffer, mime: string) {
  let valid = false;
  if (mime === 'image/svg+xml') {
    try { validateSvg(bytes); valid = true; }
    catch (error) { if (error instanceof DesignError) throw error; }
  } else if (mime === 'font/woff2') valid = bytes.length >= 48 && bytes.toString('ascii', 0, 4) === 'wOF2' && bytes.readUInt32BE(8) === bytes.length;
  else if (mime === 'application/zip') valid = bytes.length >= 22 && [0x04034b50, 0x06054b50].includes(bytes.readUInt32LE(0));
  else if (mime === 'image/x-icon') valid = bytes.length >= 22 && bytes.readUInt32LE(0) === 0x00010000 && bytes.readUInt16LE(4) > 0;
  else {
    const { default: sharp } = await import('sharp');
    const meta = await sharp(bytes, { limitInputPixels: 100_000_000 }).metadata().catch(() => undefined);
    valid = Boolean(meta?.format && mime === `image/${meta.format}`);
  }
  if (!valid) throw new DesignError('invalid_input', 'Asset bytes do not match their declared MIME type');
}

async function dimensions(bytes: Uint8Array, mimeType: string) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) return {};
  const { default: sharp } = await import('sharp');
  const metadata = await sharp(bytes, { limitInputPixels: 100_000_000 }).metadata().catch(() => undefined);
  return metadata ? { width: metadata.width, height: metadata.height } : {};
}

export class ProjectAssets {
  constructor(private readonly workspace: ProjectWorkspace) {}

  async upload(input: z.output<typeof uploadAssetInputSchema>) {
    const { target, mimeType, operationId = `asset-${randomUUID()}`, expectedRevision } = input;
    const bytes = Buffer.from(input.base64, 'base64');
    if (bytes.length > MAX_ASSET_BYTES || bytes.toString('base64') !== input.base64) throw new DesignError('invalid_input', 'Invalid asset base64 or size');
    await validateAsset(bytes, mimeType);
    const hash = hashBytes(bytes);
    if (target.kind === 'import_staging') {
      if (mimeType !== 'application/zip') throw new DesignError('invalid_input', 'Import staging accepts ZIP archives');
      const archiveResourceId = 'import-asset-' + hash.slice(7);
      const state = await validateCanonicalDirectory(this.workspace.stateDir);
      await atomicProjectWrite(state, `import-staging/${archiveResourceId}.zip`, bytes);
      return { archiveResourceId, sha256: hash, size: bytes.length, mimeType };
    }
    const { assetPath } = target;
    if (mimeType !== mimeByExtension[path.posix.extname(assetPath).toLowerCase()] || isForbiddenSourcePath(assetPath)) {
      throw new DesignError('invalid_input', 'Asset path extension must match its MIME type');
    }
    if (!expectedRevision) throw new DesignError('invalid_input', 'Asset upload requires expectedRevision for project or design-system targets');
    const asset = { path: assetPath, sha256: hash, size: bytes.length, mimeType, ...await dimensions(bytes, mimeType) };
    if (target.kind === 'design_system') {
      const revision = await this.mutateSystem(target.systemId, assetPath, expectedRevision, bytes);
      return { ...asset, contentRevision: revision };
    }
    const reader = await this.workspace.openSnapshot(target.workingCopyId, expectedRevision);
    const manifest = await readDescriptor(reader, 'design.manifest.json', manifestSchema);
    if (!manifest.assetRoots.some(dir => assetPath.startsWith(dir + '/'))) throw new DesignError('forbidden_path', 'Asset path must belong to a declared asset root');
    const result = await this.workspace.applyFiles({
      workingCopyId: target.workingCopyId, operationId, expectedRevision, changeScope: { kind: 'project' },
      changes: [{ path: assetPath, expectedHash: reader.members.get(assetPath)?.hash ?? null, content: input.base64, encoding: 'base64' }],
    });
    return { ...result, ...asset };
  }

  async list(input: z.output<typeof listAssetsInputSchema>) {
    const { target } = input;
    if (target.kind === 'design_system') {
      const { rootPath } = await this.workspace.resolveRegisteredDesignSystem(target.systemId);
      const members = await designSystemTreeMembers(rootPath);
      const contentRevision = membersDigest(members);
      if (input.contentRevision && input.contentRevision !== contentRevision) throw new DesignError('source_conflict', 'Design-system asset revision changed');
      return { contentRevision, assets: await this.inventory(members, file => readProjectBytes(rootPath, file)) };
    }
    const reader = await this.workspace.openSnapshot(target.workingCopyId, input.contentRevision, { readOnly: true });
    return { contentRevision: reader.record.contentRevision, assets: await this.inventory(reader.record.files, reader.readBytes, await this.usage(reader)) };
  }

  private async inventory(files: readonly DigestMember[], read: (path: string) => Promise<Uint8Array>, usage = new Map<string, string[]>()) {
    const assets = [];
    for (const file of files) {
      const mimeType = mimeByExtension[path.posix.extname(file.path).toLowerCase()];
      if (!mimeType) continue;
      assets.push({ path: file.path, sha256: file.hash, size: file.size, mimeType,
        ...(file.size <= MAX_ASSET_BYTES ? await dimensions(await read(file.path), mimeType) : {}), artboardIds: usage.get(file.path) ?? [] });
    }
    return assets;
  }

  private async usage(reader: SnapshotReader) {
    const { topology } = await readSnapshotTopology(reader);
    const usages = new Map<string, string[]>();
    const closures = new Map<string, ReadonlySet<string>>();
    for (const { value } of topology.artboards) {
      const entry = value.entrypoint.path;
      let closure = closures.get(entry);
      if (!closure) {
        try { closure = new Set((await collectRenderClosure(reader, [entry])).keys()); }
        catch (error) {
          if (!(error instanceof DesignError)) throw error;
          closure = new Set();
        }
        closures.set(entry, closure);
      }
      for (const file of closure) {
        if (!mimeByExtension[path.posix.extname(file).toLowerCase()]) continue;
        const ids = usages.get(file) ?? [];
        ids.push(value.id);
        usages.set(file, ids);
      }
    }
    return usages;
  }

  async delete(input: z.output<typeof deleteAssetInputSchema>) {
    const { target, expectedRevision, operationId } = input;
    const file = target.assetPath;
    if (!mimeByExtension[path.posix.extname(file).toLowerCase()] || isForbiddenSourcePath(file)) throw new DesignError('forbidden_path', 'Invalid asset path');
    if (target.kind === 'design_system') {
      const contentRevision = await this.mutateSystem(target.systemId, file, expectedRevision);
      return { contentRevision, path: file, deleted: true };
    }
    const reader = await this.workspace.openSnapshot(target.workingCopyId, expectedRevision);
    const member = reader.members.get(file);
    if (!member) throw new DesignError('missing_reference', 'Unknown asset');
    await this.assertUnused(file, reader.record.files, reader.readBytes);
    return this.workspace.applyFiles({ workingCopyId: target.workingCopyId, expectedRevision, operationId, changeScope: { kind: 'project' },
      changes: [{ path: file, expectedHash: member.hash, content: null }] });
  }

  private async assertUnused(file: string, members: readonly DigestMember[], read: (file: string) => Promise<Uint8Array>) {
    for (const member of members) {
      if (member.path === file || !/\.(?:html?|css|svg|[cm]?[jt]sx?|json|md)$/i.test(member.path)) continue;
      const source = new TextDecoder().decode(await read(member.path));
      if (referencesAsset(member.path, file, source)) throw new DesignError('asset_in_use', 'Asset is referenced by project source', { path: member.path });
    }
  }

  private async mutateSystem(systemId: string, file: string, expected: string, bytes?: Buffer) {
    const { rootPath } = await this.workspace.resolveRegisteredDesignSystem(systemId);
    const locks = path.join(this.workspace.stateDir, 'ds-locks');
    await mkdir(locks, { recursive: true, mode: 0o700 });
    await validateCanonicalDirectory(locks);
    const lock = `ds-${hashBytes(rootPath).slice(7, 39)}.lock`;
    return serializeSourceWrite(rootPath, async () => {
      const release = await acquireSourceLock(locks, lock);
      try {
        const current = await this.workspace.resolveRegisteredDesignSystem(systemId);
        if (current.rootPath !== rootPath) throw new DesignError('source_conflict', 'Design-system root changed');
        const members = await designSystemTreeMembers(rootPath);
        if (membersDigest(members) !== expected) throw new DesignError('source_conflict', 'Design-system assets changed');
        if (bytes) await atomicProjectWrite(rootPath, file, bytes);
        else {
          await this.assertUnused(file, members, source => readProjectBytes(rootPath, source));
          await rm(await resolveProjectPath(rootPath, file)).catch(error => {
            if (isMissing(error)) throw new DesignError('missing_reference', 'Unknown asset');
            throw error;
          });
        }
        const info = await lstat(await resolveProjectPath(rootPath, file)).catch(error => {
          if (isMissing(error)) return undefined;
          throw error;
        });
        if (Boolean(info) !== Boolean(bytes)) throw new DesignError('source_conflict', 'Asset changed during update');
        const revision = membersDigest(await designSystemTreeMembers(rootPath));
        this.workspace.invalidateDesignSystemCache(rootPath);
        return revision;
      } finally { await release(); }
    });
  }

  async stagedArchive(id: string) {
    if (!/^import-asset-[a-f0-9]{64}$/.test(id)) throw new DesignError('invalid_input', 'Invalid import staging reference');
    const root = await validateCanonicalDirectory(this.workspace.stateDir);
    const bytes = await readProjectBytes(root, `import-staging/${id}.zip`).catch(error => {
      if (isMissing(error)) throw new DesignError('missing_reference', 'Staged import archive was not found');
      throw error;
    });
    if (hashBytes(bytes).slice(7) !== id.slice('import-asset-'.length)) throw new DesignError('source_conflict', 'Staged import bytes changed');
    return bytes;
  }
}
