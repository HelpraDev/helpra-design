import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { RevisionFile, WorkspaceService } from '../contracts/project.js';
import { manifestSchema } from '../contracts/project.js';
import { systemSchema, type System } from '../contracts/system.js';
import type { SystemBrowserCatalog, SystemBrowserFile } from '../contracts/system-browser.types.js';
import { sourceMimeType } from '../contracts/source-mime.js';
import { hashBytes, isForbiddenSourcePath, readProjectBytes } from '../project/paths.js';
import { designSystemTreeMembers, membersDigest, type AdmitTreeMember, type DigestMember } from '../publication/digests.js';
import { admitSystemBrowserMembers, browserManifestInfo, browserPreviewPath, canonicalBrowserDocuments, parseBrowserJson } from './browser-config.js';

const systemPrefix = 'design-system/';

function browserMembers(reader: SnapshotReader, admit: AdmitTreeMember) {
 const members = reader.record.files.filter(file => file.path.startsWith(systemPrefix));
 for (const member of members) {
  if (isForbiddenSourcePath(member.path)) throw new DesignError('forbidden_path', 'Private system source is not browsable');
  admit({ path: member.path.slice(systemPrefix.length), size: member.size });
 }
 return members;
}

async function buildSystemBrowserSource(
 identity: { projectId: string; workingCopyId: string; contentRevision: string },
 reader: SnapshotReader,
 system: System,
) {
 const members = browserMembers(reader, admitSystemBrowserMembers(system));
 const files: SystemBrowserFile[] = members.map(file => ({ ...file, mimeType: sourceMimeType(file.path), text: /\.(?:json|md|html?|css|[cm]?[jt]sx?|svg|txt)$/i.test(file.path) }));
 const canonical = canonicalBrowserDocuments(system);
 const document = async (relative: string) => {
  const path = systemPrefix + relative;
  const file = files.find(file => file.path === path);
  if (!file) return null;
  return { path, hash: file.hash, data: parseBrowserJson((await reader.readFile(path)).content) };
 };
 const manifest = await document(canonical.manifest), tokens = await document(canonical.tokens);
 const info = browserManifestInfo(manifest?.data);
 const previews: SystemBrowserCatalog['previews'] = [];
 for (const file of files.filter(file => browserPreviewPath.test(file.path.slice(systemPrefix.length)))) {
  const source = (await reader.readFile(file.path)).content, card = /@dsCard([^\r\n]*)/.exec(source)?.[1] ?? '';
  const attributes = Object.fromEntries([...card.matchAll(/([A-Za-z]+)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)].map(match => [match[1], match[2] ?? match[3] ?? match[4]]));
  const name = file.path.split('/')[2] ?? 'Preview', declared = info.components?.find(component => component.name === name);
  const dimension = (key: string, fallback: number, maximum: number) => { const value = Number(attributes[key]); return Number.isFinite(value) && value > 0 ? Math.min(maximum, Math.max(1, Math.round(value))) : fallback; };
  const group = declared?.group ?? attributes.group;
  previews.push({ id: file.path.slice('design-system/'.length), path: file.path, name: name.slice(0, 200), ...(group ? { group: group.slice(0, 200) } : {}), ...(declared?.summary ? { summary: declared.summary.slice(0, 2000) } : {}), listed: Boolean(declared), width: dimension('width', 960, 2048), height: dimension('height', 240, 4096) });
 }
 const catalog: SystemBrowserCatalog = { kind: 'catalog', manifest, tokens, files, previews };
 if (Buffer.byteLength(JSON.stringify(catalog)) > 4 * 1024 * 1024) throw new DesignError('resource_limit', 'System catalog exceeds browser limit');
 const systemDigest = membersDigest(files.map(file => ({ path: file.path.slice('design-system/'.length), hash: file.hash, size: file.size })));
 return { ...identity, systemDigest, catalog, reader };
}

export async function readSystemBrowserSource(workspace: WorkspaceService, workingCopyId: string, revision?: string) {
 const registered = (await workspace.listWorkingCopies()).find(entry => entry.workingCopyId === workingCopyId);
 if (!registered) throw new DesignError('project_not_registered', 'Unknown working copy');
 if (!revision) { revision = (await workspace.revision(workingCopyId)).contentRevision; await workspace.ensureSnapshot(workingCopyId, revision); }
 const reader = await workspace.openSnapshot(workingCopyId, revision, { requireSaved: true });
 browserMembers(reader, admitSystemBrowserMembers());
 const native = manifestSchema.parse(JSON.parse((await reader.readFile('design.manifest.json')).content) as unknown);
 if (native.projectId !== registered.projectId) throw new DesignError('source_conflict', 'Saved project differs from registered identity');
 const system = systemSchema.parse(JSON.parse((await reader.readFile(native.designSystem)).content) as unknown);
 return buildSystemBrowserSource({ projectId: native.projectId, workingCopyId, contentRevision: revision }, reader, system);
}

export async function readStandaloneDesignSystemBrowserSource(rootPath: string, system: System, pinned?: DigestMember[]) {
 const rawMembers = pinned ?? await designSystemTreeMembers(rootPath, { admit: admitSystemBrowserMembers(system) });
 const files: RevisionFile[] = rawMembers.map(file => ({ path: `design-system/${file.path}`, hash: file.hash, size: file.size }));
 const contentRevision = membersDigest(rawMembers);
 const members = new Map(files.map(file => [file.path, file]));
 const readBytes = async (relative: string): Promise<Uint8Array> => {
  const file = members.get(relative);
  if (!file || !relative.startsWith('design-system/')) throw new DesignError('forbidden_path', 'File is outside design system inventory', { path: relative });
  const bytes = await readProjectBytes(rootPath, relative.slice('design-system/'.length), false, file.size);
  if (hashBytes(bytes) !== file.hash || bytes.length !== file.size) throw new DesignError('source_conflict', 'Design system file changed during read', { path: relative });
  return bytes;
 };
 const reader: SnapshotReader = {
  record: Object.freeze({
   available: false as const,
   contentRevision,
   files: Object.freeze(files.map(file => Object.freeze({ ...file }))),
   coverage: Object.freeze({ complete: true, known: files.length, unknown: 0, warnings: Object.freeze([]) }),
   createdAt: new Date().toISOString(),
  }),
  members: Object.freeze({ get: (relative: string) => members.get(relative), has: (relative: string) => members.has(relative) }),
  readBytes,
  async readFile(relative) {
   const bytes = await readBytes(relative);
   return { path: relative, content: Buffer.from(bytes).toString('utf8'), hash: hashBytes(bytes) };
  },
 };
 return buildSystemBrowserSource({ projectId: system.id, workingCopyId: `ds:${system.id}`, contentRevision }, reader, system);
}
