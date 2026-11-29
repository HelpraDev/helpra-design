import { lstat, readdir } from 'node:fs/promises';
import { DesignError } from '../contracts/common.js';
import { hashBytes, isForbiddenSourcePath, isMissing, readProjectBytes, resolveProjectPath, validateCanonicalDirectory } from '../project/paths.js';

export interface DigestMember { path: string; hash: string; size: number }
async function readMember(root: string, relative: string): Promise<DigestMember> {
 const bytes = await readProjectBytes(root, relative, true);
 return { path: relative, hash: hashBytes(bytes), size: bytes.length };
}
export async function treeMembers(root: string, prefix = '', skip = new Set<string>()): Promise<DigestMember[]> {
 const files: DigestMember[] = [];
 const visit = async (relative: string, ordinaryFile = false): Promise<void> => {
  if (skip.has(relative)) return;
  // A directory entry is only a hint. The read still checks every parent,
  // rejects symlinks and verifies the opened handle is an ordinary file.
  if (ordinaryFile) { files.push(await readMember(root, relative)); return; }
  const filename = relative ? await resolveProjectPath(root, relative, { internal: true }) : root;
  let stat;
  try { stat = await lstat(filename); } catch (error) { if (isMissing(error)) return; throw error; }
  if (stat.isSymbolicLink()) throw new DesignError('forbidden_path', 'Publication cannot contain symbolic links');
  if (stat.isDirectory()) {
   const entries = (await readdir(filename, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
   for (const entry of entries) await visit(relative ? `${relative}/${entry.name}` : entry.name, entry.isFile());
  } else if (stat.isFile()) files.push(await readMember(root, relative));
  else throw new DesignError('forbidden_path', 'Publication supports ordinary files only');
 };
 await visit(prefix);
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
export async function designSystemTreeMembers(designSystemRoot: string): Promise<DigestMember[]> {
 const canonical = await validateCanonicalDirectory(designSystemRoot);
 const all = await treeMembers(canonical, '', new Set(['.git', '.system', 'exports']));
 return all.filter(file => !isForbiddenSourcePath(file.path));
}
