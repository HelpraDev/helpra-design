import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { PublicationReceipt, StorePublicationReceipt } from '../contracts/publication.types.js';
import { readGuideBundle } from '../guide/bundle.js';
import { assertPublishedGitSource, inspectGit } from '../project/git.js';
import { contained } from '../project/paths.js';
import { cutoverBindingSchema, cutoverProofSchema } from './cutover.schemas.js';
import type { CutoverBinding, CutoverProof } from './cutover.types.js';
import { membersDigest, treeMembers } from './digests.js';
import { auditPublicationDurable } from './durable.js';
import { CATALOG_DIRECTORY, NATIVE_CATALOGS, STORE_DURABLE_PATHS, STORE_GUIDE_PATH } from './store.constants.js';
import { validateStorePublication } from './validate-store.js';

function portableCatalog(receipt: PublicationReceipt) {
 const { history, durable, ...portable } = receipt;
 return portable;
}
function invalid(): never { throw new DesignError('publication_invalid', 'Prepared source proof does not describe this candidate'); }

/** Full audit while the old service is still available. Capture an exact source inventory afterwards. */
export async function prepareCutoverPublication(root: string, gitCommit: string, binding: CutoverBinding): Promise<{ receipt: StorePublicationReceipt; proof: CutoverProof }> {
 cutoverBindingSchema.parse(binding);
 const receipt = await validateStorePublication(root, gitCommit);
 const members = await treeMembers(root, '', new Set(STORE_DURABLE_PATHS));
 if (membersDigest(members) !== receipt.sourceTreeDigest) invalid();
 for (const catalog of ['business', 'works'] as const) {
  const prefix = `${CATALOG_DIRECTORY}/${catalog}/`;
  const native = members.filter(file => file.path.startsWith(prefix)).map(file => ({ ...file, path: file.path.slice(prefix.length) }));
  if (membersDigest(native) !== receipt.catalogs[catalog].sourceTreeDigest) invalid();
 }
 await assertPublishedGitSource(root, members.map(file => file.path), gitCommit);
 const proof = cutoverProofSchema.parse({
  schemaVersion: 1, validator: 'portable-source-v1', binding, candidateRoot: await realpath(root), gitCommit,
  sourceTreeDigest: receipt.sourceTreeDigest, members,
  catalogs: { business: portableCatalog(receipt.catalogs.business), works: portableCatalog(receipt.catalogs.works) }, guide: receipt.guide,
 });
 return { receipt, proof };
}

/** The host mounts this private file separately, read-only; the project cannot supply it. */
export async function readCutoverProof(filename: string, candidate: string): Promise<CutoverProof> {
 if (contained(await realpath(candidate), path.resolve(filename)) || contained(await realpath(candidate), await realpath(filename))) invalid();
 const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) invalid();
  return cutoverProofSchema.parse(JSON.parse((await handle.readFile()).toString('utf8')) as unknown);
 } finally { await handle.close(); }
}

async function provePortableSource(root: string, proof: CutoverProof): Promise<void> {
 const git = await inspectGit(root);
 if (git.gitRoot !== path.resolve(root) || git.gitCommit !== proof.gitCommit) invalid();
 const members = await treeMembers(root, '', new Set(STORE_DURABLE_PATHS));
 if (membersDigest(members) !== proof.sourceTreeDigest || JSON.stringify(members) !== JSON.stringify(proof.members)) invalid();
 await assertPublishedGitSource(root, members.map(file => file.path), proof.gitCommit);
}

/** Internal post-drain path only. Public audits and service startup always run full validation. */
export async function validateAssembledPublication(root: string, gitCommit: string, binding: CutoverBinding, input: CutoverProof): Promise<StorePublicationReceipt> {
 const proof = cutoverProofSchema.parse(input);
 cutoverBindingSchema.parse(binding);
 if (proof.candidateRoot !== path.resolve(root) || proof.candidateRoot !== await realpath(root) || proof.gitCommit !== gitCommit ||
     proof.binding.candidateId !== binding.candidateId || proof.binding.validatorImage !== binding.validatorImage) invalid();
 for (const catalog of ['business', 'works'] as const) {
  if (proof.catalogs[catalog].projectId !== NATIVE_CATALOGS[catalog].projectId || proof.catalogs[catalog].gitCommit !== gitCommit) invalid();
 }
 await provePortableSource(root, proof);
 // Nothing from the earlier history/review/local/exports audit is reused.
 const business = await auditPublicationDurable(path.join(root, CATALOG_DIRECTORY, 'business'));
 const works = await auditPublicationDurable(path.join(root, CATALOG_DIRECTORY, 'works'));
 const guide = await readGuideBundle(path.join(root, STORE_GUIDE_PATH), gitCommit);
 await provePortableSource(root, proof);
 if (JSON.stringify(guide.identity) !== JSON.stringify(proof.guide)) invalid();
 return {
  schemaVersion: 1, repository: 'example-org/design-assets', branch: 'dev', gitCommit,
  sourceTreeDigest: proof.sourceTreeDigest, guide: guide.identity,
  catalogs: { business: { ...proof.catalogs.business, ...business }, works: { ...proof.catalogs.works, ...works } },
 };
}
