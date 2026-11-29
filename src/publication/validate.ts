import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import { designLockSchema, externalDesignSystemPinSchema, manifestSchema, type Manifest, type ProjectTopology } from '../contracts/project.js';
import type { PublicationReceipt } from '../contracts/publication.types.js';
import { validateGraph } from '../graph/validate.js';
import { liveRevisionReader } from './live-reader.js';
import { verifyProjectScreens } from '../project/screen-policy.js';
import { loadProject, parseFile } from '../project/format.js';
import { validateDesignSystemRoot } from '../project/design-systems.js';
import { inspectGit, assertPublishedGitSource } from '../project/git.js';
import { hashBytes, isForbiddenSourcePath, readProjectBytes } from '../project/paths.js';
import { scanRevision } from '../project/revisions.js';
import { inputReferences, resolveInputReference } from '../render/input-references.js';
import type { InputReference } from '../render/input-references.types.js';
import { compileDesignTokens } from '../system/tokens.js';
import { canonicalTreeSha256, designSystemTreeMembers, membersDigest, treeMembers } from './digests.js';
import { auditPublicationDurable } from './durable.js';

export interface ValidatePublicationOptions {
 designSystemRoot?: string;
}

const pinSchema = z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/), treeSha256: z.string().regex(/^[a-f0-9]{64}$/), files: z.array(z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().nonnegative() })).min(1) });
async function externalSystemPin(root: string, manifest: Manifest, designSystemRoot: string): Promise<PublicationReceipt['system']> {
 const ref = manifest.designSystemRef;
 if (!ref) throw new DesignError('publication_invalid', 'External design system reference is missing');
 const lock = await parseFile(root, 'design.lock.json', designLockSchema);
 const rawPin = lock.designSystem ?? lock.extensions?.sharedDesignSystem;
 const parsedPin = externalDesignSystemPinSchema.safeParse(rawPin);
 if (!parsedPin.success) throw new DesignError('publication_invalid', 'External design system lock pin (systemId, commitSha) is missing or invalid');
 const pin = parsedPin.data;
 if (pin.systemId !== ref.systemId) throw new DesignError('publication_invalid', 'Pinned design systemId differs from designSystemRef.systemId');
 const dsGit = await inspectGit(designSystemRoot);
 if (dsGit.gitCommit !== pin.commitSha) throw new DesignError('publication_invalid', 'Pinned external design system commit differs from designSystemRoot HEAD');
 const dsMembers = await designSystemTreeMembers(designSystemRoot);
 if (!dsMembers.length) throw new DesignError('publication_invalid', 'External design system has no source files');
 if (pin.treeSha256 && canonicalTreeSha256(dsMembers) !== pin.treeSha256) throw new DesignError('publication_invalid', 'Pinned external design system treeSha256 differs');
 return { gitCommit: pin.commitSha, treeDigest: membersDigest(dsMembers.map(file => ({ ...file, path: `design-system/${file.path}` }))) };
}
async function systemPin(root: string, manifest: Manifest, designSystemRoot?: string): Promise<PublicationReceipt['system']> {
 if (manifest.designSystemRef) {
  if (!designSystemRoot) throw new DesignError('missing_design_system', `Design system "${manifest.designSystemRef.systemId}" root is required for validation`, { systemId: manifest.designSystemRef.systemId, ...(manifest.designSystemRef.repo ? { repo: manifest.designSystemRef.repo } : {}) });
  return externalSystemPin(root, manifest, designSystemRoot);
 }
 const lock = z.object({ extensions: z.object({ sharedDesignSystem: pinSchema }) }).parse(JSON.parse((await readProjectBytes(root, 'design.lock.json')).toString('utf8')) as unknown);
 const pin = lock.extensions.sharedDesignSystem;
 const actual = await treeMembers(root, 'design-system');
 if (actual.length !== pin.files.length || new Set(pin.files.map(file => file.path)).size !== pin.files.length) throw new DesignError('publication_invalid', 'Pinned system member count differs');
 for (const file of pin.files) if (!actual.some(item => item.path === `design-system/${file.path}` && item.hash === `sha256:${file.sha256}` && item.size === file.bytes)) throw new DesignError('publication_invalid', 'Pinned system member differs');
 if (hashBytes(pin.files.map(file => `${file.sha256}  ${file.path}\n`).join('')) !== `sha256:${pin.treeSha256}`) throw new DesignError('publication_invalid', 'Pinned system digest differs');
 return { gitCommit: pin.commit, treeDigest: membersDigest(actual) };
}
/** Read-only full validation. Never reconstructs or repairs saved history. */
export async function validatePublication(root: string, projectId: string, gitCommit?: string, requireGraph = false, onTopology?: (topology: ProjectTopology) => void, options?: ValidatePublicationOptions): Promise<PublicationReceipt> {
 const manifest = await parseFile(root, 'design.manifest.json', manifestSchema);
 let designSystemRoot: string | undefined;
 if (manifest.designSystemRef) {
  if (!options?.designSystemRoot) {
   throw new DesignError('missing_design_system', `Design system "${manifest.designSystemRef.systemId}" root is required for validation`, {
    systemId: manifest.designSystemRef.systemId,
    ...(manifest.designSystemRef.repo ? { repo: manifest.designSystemRef.repo } : {}),
   });
  }
  designSystemRoot = (await validateDesignSystemRoot(options.designSystemRoot, manifest.designSystemRef.systemId)).rootPath;
 }
 const loaded = await loadProject(root, undefined, designSystemRoot);
 if (loaded.manifest.projectId !== projectId || !loaded.system || loaded.diagnostics.some(item => item.severity === 'error')) throw new DesignError('publication_invalid', 'Native catalog identity or topology is invalid');
 const git = await inspectGit(root);
 if (gitCommit && git.gitCommit !== gitCommit) throw new DesignError('publication_invalid', 'Candidate Git HEAD differs');
 const system = await systemPin(root, loaded.manifest, designSystemRoot);
 const revision = await scanRevision(root, loaded.manifest, gitCommit, undefined, designSystemRoot);
 const runtimeReferences = new Map<string, InputReference[]>();
 for (const file of revision.files) {
  const bytes = await readProjectBytes(root, file.path, false, undefined, undefined, designSystemRoot);
  const references = inputReferences(file.path, bytes);
  for (const reference of references) if (/^(?:https?:|\/\/|blob:)/i.test(reference.value)) throw new DesignError('publication_invalid', 'Catalog contains a remote runtime resource');
  runtimeReferences.set(file.path, references);
 }
 // Both passes consume the same parsed references. Keep remote rejection before
 // closure resolution without retaining source buffers or parsing them twice.
 for (const [owner, references] of runtimeReferences) {
  for (const reference of references) resolveInputReference(owner, reference, runtimeReferences, undefined, loaded.system.importSpecifier);
 }
 const tokenFiles: Record<string, string> = {};
 for (const file of Object.values(loaded.system.tokens)) tokenFiles[file] = (await readProjectBytes(root, file, false, undefined, undefined, designSystemRoot)).toString('utf8');
 const tokens = compileDesignTokens(loaded.system, tokenFiles);
 if (!tokens.passed) throw new DesignError('publication_invalid', 'Catalog tokens are invalid');
 const reader = liveRevisionReader(root, revision, designSystemRoot);
 await verifyProjectScreens(reader, loaded.manifest, loaded.topology);
 const graph = await validateGraph(reader, projectId, loaded.topology, requireGraph);
 const source = await treeMembers(root, '', new Set(['.git', '.system', 'exports']));
 if (source.some(file => isForbiddenSourcePath(file.path) && !(file.path.split('/').at(-1) === '.gitkeep' && file.size === 0) && file.path !== '.gitignore')) throw new DesignError('publication_invalid', 'Catalog contains a private source path');
 if (gitCommit) await assertPublishedGitSource(root, source.map(file => file.path), gitCommit);
 const finalRevision = await scanRevision(root, loaded.manifest, gitCommit, undefined, designSystemRoot);
 if (finalRevision.contentRevision !== revision.contentRevision) throw new DesignError('source_conflict', 'Catalog changed during publication validation');
 const receipt: PublicationReceipt = { schemaVersion: 1, projectId, contentRevision: revision.contentRevision, sourceTreeDigest: membersDigest(source), ...(gitCommit ? { gitCommit } : {}), topology: { canvases: loaded.topology.canvases.length, pages: loaded.topology.pages.length, artboards: loaded.topology.artboards.length }, system, graph, ...await auditPublicationDurable(root) };
 onTopology?.(loaded.topology);
 return receipt;
}
