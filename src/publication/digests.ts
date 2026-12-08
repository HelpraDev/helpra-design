import { lstat, opendir } from 'node:fs/promises';
import { MAX_DOCUMENT_BYTES } from '../contracts/design-system-skill.js';
import { dsDocPathSchema } from '../contracts/design-system-themes.js';
import { DesignError } from '../contracts/common.js';
import { digestProjectFile, hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, readProjectFile, resolveProjectPath, validateCanonicalDirectory } from '../project/paths.js';

export interface DigestMember { path: string; hash: string; size: number }
type TreeMemberSize = Pick<DigestMember, 'path' | 'size'>;
export type AdmitTreeMember = (file: TreeMemberSize) => void;
export interface TreeReadLimits {
 admit?: AdmitTreeMember;
 checkInventory?: (members: ReadonlyMap<string, number>) => Promise<void>;
}
async function readMember(root: string, relative: string): Promise<DigestMember> {
 const bytes = await readProjectBytes(root, relative, true);
 return { path: relative, hash: hashBytes(bytes), size: bytes.length };
}
async function visitTree(root: string, prefix: string, skip: (relative: string) => boolean, file: (relative: string) => Promise<void>): Promise<void> {
 const visit = async (relative: string, ordinaryFile = false): Promise<void> => {
  if (skip(relative)) return;
  // A directory entry is only a hint. The read still checks every parent,
  // rejects symlinks and verifies the opened handle is an ordinary file.
  if (ordinaryFile) return file(relative);
  const filename = relative ? await resolveProjectPath(root, relative, { internal: true }) : root;
  let stat;
  try { stat = await lstat(filename); } catch (error) { if (isMissing(error)) return; throw error; }
  if (stat.isSymbolicLink()) throw new DesignError('forbidden_path', 'Publication cannot contain symbolic links');
  if (stat.isDirectory()) {
   for await (const entry of await opendir(filename)) await visit(relative ? `${relative}/${entry.name}` : entry.name, entry.isFile());
  } else if (stat.isFile()) await file(relative);
  else throw new DesignError('forbidden_path', 'Publication supports ordinary files only');
 };
 await visit(prefix);
}
export async function treeMembers(root: string, prefix = '', skip = new Set<string>()): Promise<DigestMember[]> {
 const files: DigestMember[] = [];
 await visitTree(root, prefix, relative => skip.has(relative), async relative => {
  files.push(await readMember(root, relative));
 });
 return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
/** Canonical digests encode sorted relative path, SHA-256 and byte size as JSON. */
export function membersDigest(files: DigestMember[]): string {
 const canonical = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))).map(({ path, hash, size }) => ({ path, hash, size }));
 return hashBytes(JSON.stringify(canonical));
}
export async function treeDigest(root: string, prefix: string): Promise<string> { return membersDigest(await treeMembers(root, prefix)); }
export function canonicalTreeSha256(files: DigestMember[]): string {
 const sorted = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
 return hashBytes(sorted.map(file => `${file.hash.slice(7)}  ${file.path}\n`).join('')).slice(7);
}
export async function designSystemInventory(canonicalRoot: string, admit: AdmitTreeMember): Promise<Map<string, number>> {
 const inventory = new Map<string, number>();
 await visitTree(canonicalRoot, '', file => file === 'exports' || isForbiddenSourcePath(file), async file => {
  const stat = await lstat(await resolveProjectPath(canonicalRoot, file));
  if (!stat.isFile()) throw new DesignError('forbidden_path', 'Design system inventory requires ordinary files');
  admit({ path: file, size: stat.size });
  inventory.set(file, stat.size);
 });
 return inventory;
}

export async function designSystemTreeMembers(designSystemRoot: string, limits?: TreeReadLimits): Promise<DigestMember[]> {
 const canonical = await validateCanonicalDirectory(designSystemRoot);
 const inventory = await designSystemInventory(canonical, limits?.admit ?? (() => {}));
 await limits?.checkInventory?.(inventory);
 const files: DigestMember[] = [];
 for (const [path, size] of inventory) {
  // Catalogs and write preconditions need the exact tree digest even for documents the reader cannot load.
  const hash = size > MAX_DOCUMENT_BYTES && dsDocPathSchema.safeParse(path).success
   ? (await digestProjectFile(canonical, path, { requireCanonicalRoot: true, expectedSize: size })).hash
   : await readProjectFile(canonical, path, { requireCanonicalRoot: true, expectedSize: size }, hashBytes);
  files.push({ path, size, hash });
 }
 return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
