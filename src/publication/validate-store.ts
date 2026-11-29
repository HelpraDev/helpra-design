import path from 'node:path';
import { realpath } from 'node:fs/promises';
import type { ProjectTopology } from '../contracts/project.js';
import type { StorePublicationReceipt, CatalogId } from '../contracts/publication.types.js';
import { DesignError } from '../contracts/common.js';
import { inspectGit, assertPublishedGitSource } from '../project/git.js';
import { isForbiddenSourcePath } from '../project/paths.js';
import { readGuideBundle } from '../guide/bundle.js';
import { membersDigest, treeMembers } from './digests.js';
import { CATALOG_DIRECTORY, NATIVE_CATALOGS, STORE_DURABLE_PATHS, STORE_GUIDE_PATH, STORE_METADATA_PATHS } from './store.constants.js';
import { validatePublication } from './validate.js';

export async function validateStorePublication(root: string, gitCommit: string, onTopology?: (catalog: CatalogId, topology: ProjectTopology) => void): Promise<StorePublicationReceipt> {
 const canonicalRoot = await realpath(root);
 const git = await inspectGit(canonicalRoot);
 if (git.gitRoot !== canonicalRoot || git.gitCommit !== gitCommit) throw new DesignError('publication_invalid', 'Store must be the exact common Git checkout');
 const business = await validatePublication(path.join(root, CATALOG_DIRECTORY, 'business'), NATIVE_CATALOGS.business.projectId, gitCommit, true, topology => onTopology?.('business', topology));
 const works = await validatePublication(path.join(root, CATALOG_DIRECTORY, 'works'), NATIVE_CATALOGS.works.projectId, gitCommit, true, topology => onTopology?.('works', topology));
 const guide = await readGuideBundle(path.join(root, STORE_GUIDE_PATH), gitCommit);
 const source = await treeMembers(root, '', new Set(STORE_DURABLE_PATHS));
 if (!source.some(file => file.path.startsWith('design-system/'))) throw new DesignError('publication_invalid', 'Shared system source is missing');
 if (source.some(file => isForbiddenSourcePath(file.path) && !(file.path.split('/').at(-1) === '.gitkeep' && file.size === 0) && !STORE_METADATA_PATHS.some(relative => relative === file.path))) throw new DesignError('publication_invalid', 'Store contains a private portable source member');
 await assertPublishedGitSource(root, source.map(file => file.path), gitCommit);
 return { schemaVersion: 1, repository: 'example-org/design-assets', branch: 'dev', gitCommit, sourceTreeDigest: membersDigest(source), catalogs: { business, works }, guide: guide.identity };
}
