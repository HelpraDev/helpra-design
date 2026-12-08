import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DesignError, hashSchema, relativePathSchema } from '../contracts/common.js';
import { hashBytes, isForbiddenSourcePath, readProjectFile, validateCanonicalDirectory } from '../project/paths.js';
import { renderIdPattern } from './render-keys.js';

const buildIdSchema = z.string().regex(renderIdPattern);
const member = relativePathSchema.refine(file => !isForbiddenSourcePath(file));
const receiptSchema = z.strictObject({ buildId: buildIdSchema, manifestHash: hashSchema });
const requestId = z.int().positive();
export const viteBuildRequestSchema = z.strictObject({ protocol: z.literal(1), id: requestId, params: receiptSchema });
export const viteWorkerMessageSchema = z.union([
 viteBuildRequestSchema,
 z.strictObject({ protocol: z.literal(1), type: z.literal('shutdown') }),
]);
const reply = { protocol: z.literal(1), id: requestId, rssBytes: z.int().nonnegative() };
export const viteWorkerResponseSchema = z.discriminatedUnion('ok', [
 z.strictObject({ ...reply, ok: z.literal(true) }),
 z.strictObject({ ...reply, ok: z.literal(false), code: z.string().min(1), message: z.string().min(1) }),
]);
export type ViteWorkerRequest = z.infer<typeof viteBuildRequestSchema>;
export type ViteWorkerResponse = z.infer<typeof viteWorkerResponseSchema>;
type Receipt = z.infer<typeof receiptSchema>;

export interface ViteBuildParams {
 readonly inputRoot: string;
 readonly outDir: string;
 readonly entryFile: string;
 readonly inputKeys: readonly string[];
 readonly componentDirs?: readonly string[];
 readonly importSpecifier?: string;
 readonly staging?: Receipt & { readonly buildsRoot: string };
}

const inventorySchema = z.array(z.strictObject({ key: member, digest: hashSchema, size: z.int().nonnegative() }))
 .refine(entries => new Set(entries.map(entry => entry.key)).size === entries.length);
const settings = z.strictObject({
 entryFile: member,
 framework: z.enum(['html', 'react']),
 encodedReactEntry: member.optional(),
 componentDirs: z.array(member).optional(),
 importSpecifier: z.string().min(1).optional(),
 fixture: member.optional(),
 descriptors: z.array(member),
});
const manifestSchema = settings.extend({
 buildId: buildIdSchema,
 snapshot: inventorySchema,
 generated: inventorySchema,
});
const manifestFile = 'job.json';
export const sourceStaging = 'snapshot/input';
export type ViteBuildSettings = z.input<typeof settings>;
type Files = ReadonlyMap<string, Uint8Array>;

async function writeMembers(root: string, files: Files, signal?: AbortSignal) {
 await mkdir(root, { mode: 0o700 });
 const inventory: z.infer<typeof inventorySchema> = [];
 for (const [key, bytes] of files) {
  signal?.throwIfAborted();
  if (!member.safeParse(key).success) throw new DesignError('forbidden_path', 'Invalid staged build member');
  const target = path.join(root, key);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal });
  inventory.push({ key, digest: hashBytes(bytes), size: bytes.byteLength });
 }
 return inventory;
}

/** The renderer calls this only in the build directory it has exclusively created. */
export async function writeBuildStaging(
 buildsRoot: string, buildId: string, metadata: ViteBuildSettings, snapshot: Files, generated: Files, signal?: AbortSignal,
): Promise<ViteBuildParams> {
 const root = await checkedBuildRoot(buildsRoot, buildId);
 await mkdir(path.join(root, 'snapshot'), { mode: 0o700 });
 const manifest = manifestSchema.parse({
  ...metadata, buildId,
  snapshot: await writeMembers(path.join(root, sourceStaging), snapshot, signal),
  generated: await writeMembers(path.join(root, 'generated'), generated, signal),
 });
 const payload = JSON.stringify(manifest);
 await writeFile(path.join(root, manifestFile), payload, { flag: 'wx', mode: 0o400, signal });
 return {
  inputRoot: path.join(root, 'input'), outDir: path.join(root, 'output'),
  entryFile: manifest.entryFile, inputKeys: [...snapshot.keys()],
  staging: { buildsRoot, buildId, manifestHash: hashBytes(payload) },
 };
}

async function checkedBuildRoot(buildsRoot: string, buildId: string): Promise<string> {
 if (!buildIdSchema.safeParse(buildId).success || path.basename(buildsRoot) !== 'builds') {
  throw new DesignError('forbidden_path', 'Invalid staging identity');
 }
 await validateCanonicalDirectory(buildsRoot, { requireCanonical: true });
 return validateCanonicalDirectory(path.join(buildsRoot, buildId), { requireCanonical: true });
}

async function loadMembers(root: string, entries: z.output<typeof inventorySchema>) {
 await validateCanonicalDirectory(root, { requireCanonical: true });
 const files = new Map<string, Uint8Array>();
 for (const entry of entries) {
  const bytes = await readProjectFile(root, entry.key, { requireCanonicalRoot: true, expectedSize: entry.size }, bytes => {
   if (hashBytes(bytes) !== entry.digest) throw new DesignError('forbidden_path', 'Staged build member differs from its receipt');
   return bytes;
  });
  files.set(entry.key, bytes);
 }
 return files;
}

export async function readBuildStaging(buildsRoot: string, rawReceipt: Receipt) {
 const receipt = receiptSchema.parse(rawReceipt);
 const root = await checkedBuildRoot(buildsRoot, receipt.buildId);
 const manifest = await readProjectFile(root, manifestFile, { requireCanonicalRoot: true, maxBytes: 4 * 1024 * 1024 }, bytes => {
  if (hashBytes(bytes) !== receipt.manifestHash) throw new DesignError('forbidden_path', 'Build receipt does not match its staging');
  const result = manifestSchema.safeParse(JSON.parse(bytes.toString('utf8')));
  if (!result.success || result.data.buildId !== receipt.buildId) throw new DesignError('forbidden_path', 'Build staging is not owned by the requested job');
  return result.data;
 });
 return {
  root, manifest,
  snapshot: await loadMembers(path.join(root, sourceStaging), manifest.snapshot),
  generated: await loadMembers(path.join(root, 'generated'), manifest.generated),
 };
}

/** Direct, in-process callers supply an already selected workspace, never IPC paths. */
export async function loadDirectInput(root: string, key: string): Promise<Uint8Array> {
 const selected = member.parse(key);
 return readProjectFile(root, selected, { requireCanonicalRoot: true, maxBytes: 64 * 1024 * 1024 }, bytes => bytes);
}
