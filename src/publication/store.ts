import { watch, type FSWatcher } from 'chokidar';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { FileCache } from '../project/file-cache.js';
import { readProjectFile } from '../project/paths.js';
import { DesignError } from '../contracts/common.js';
import type { GuideBundle } from '../contracts/guide.types.js';
import type { PublicationMetadata, PublicationReceipt, PublishedCatalog, StorePublicationReceipt } from '../contracts/publication.types.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import type { ServerConfiguration } from '../service/server-config.types.js';
import { readGuideBundle } from '../guide/bundle.js';
import { publicationStatusSchema } from './schemas.js';
import { validateStorePublication } from './validate-store.js';
import { CATALOG_DIRECTORY, NATIVE_CATALOGS, STORE_DURABLE_PATHS, STORE_GUIDE_PATH } from './store.constants.js';
import type { GraphNode } from '../contracts/graph.types.js';
import type { ProjectCanvasSummary } from '../contracts/operations.js';
import { graphNodes } from '../graph/projection.js';
import { summarizeTopologyCanvases } from '../project/catalog-summary.js';
import type { NavigationIndex } from './navigation.types.js';
import { indexNavigation, readNavigation } from './navigation.js';
import type { CatalogId } from '../contracts/publication.types.js';
import { matchesTopologyContinuation } from '../service/context-cursor.js';

const statusKey = {};

export class PublicationStore {
 private readonly statusCache = new FileCache();
 private readonly active = new Map<string, { catalog: PublishedCatalog; receipt: PublicationReceipt; navigation: NavigationIndex; nodes: GraphNode[]; summary: { canvases: ProjectCanvasSummary[]; pendingApprovalCount: number } }>();
 private invalid = false;
 private watcher?: FSWatcher;
 private receipt?: StorePublicationReceipt;
 private bundle?: GuideBundle;
 constructor(private readonly config: ServerConfiguration, private readonly workspace: ProjectWorkspace) {}
 private async readStatus() {
  const { dir, base } = path.parse(this.config.publicationFile);
  return readProjectFile(dir, base, { internal: true, memo: { cache: this.statusCache, key: statusKey } },
   bytes => publicationStatusSchema.parse(JSON.parse(bytes.toString('utf8')) as unknown));
 }
 async initialize(): Promise<void> {
  const status = await this.readStatus(), root = await realpath(this.config.storeRoot);
  if (root !== this.config.storeRoot || this.config.projects.length !== 2 || new Set(this.config.projects.map(project => project.catalogId)).size !== 2) throw new DesignError('publication_invalid', 'The exact common store roots are required');
  for (const project of this.config.projects) if (project.rootPath !== path.join(root, CATALOG_DIRECTORY, project.catalogId) || project.rootPath !== await realpath(project.rootPath) || project.projectId !== NATIVE_CATALOGS[project.catalogId].projectId) throw new DesignError('publication_invalid', 'Server catalog root or identity differs');
  for (const entry of await this.workspace.listWorkingCopies()) if (!this.config.projects.some(project => project.rootPath === entry.rootPath && project.projectId === entry.projectId)) throw new DesignError('publication_invalid', 'Unexpected registered server catalog');
  this.watcher = watch(root, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 }, ignored: filename => { const relative = path.relative(root, filename).split(path.sep).join('/'); return STORE_DURABLE_PATHS.some(prefix => relative === prefix || relative.startsWith(prefix + '/')); } });
  this.watcher.on('all', () => this.invalidate()); this.watcher.on('error', () => this.invalidate());
  await new Promise<void>((resolve, reject) => { this.watcher?.once('ready', resolve); this.watcher?.once('error', reject); });
  const commit = status.catalogs[0]?.source.gitCommit;
  if (!commit) throw new DesignError('publication_invalid', 'Published Git generation is missing');
  const navigation = new Map<CatalogId, { navigation: NavigationIndex; nodes: GraphNode[]; summary: { canvases: ProjectCanvasSummary[]; pendingApprovalCount: number } }>();
  this.receipt = await validateStorePublication(root, commit, (catalogId, topology) => navigation.set(catalogId, { navigation: indexNavigation(topology), nodes: graphNodes(topology), summary: summarizeTopologyCanvases(topology) }));
  this.bundle = await readGuideBundle(path.join(root, STORE_GUIDE_PATH), commit);
  if (status.storeTreeDigest !== this.receipt.sourceTreeDigest || JSON.stringify(status.guide) !== JSON.stringify(this.receipt.guide) || JSON.stringify(this.bundle.identity) !== JSON.stringify(this.receipt.guide)) throw new DesignError('publication_invalid', 'Shared source or guide differs from publication');
  for (const project of this.config.projects) {
   const catalog = status.catalogs.find(item => item.catalogId === project.catalogId), receipt = this.receipt.catalogs[project.catalogId];
   if (!catalog || receipt.contentRevision !== catalog.contentRevision || receipt.sourceTreeDigest !== catalog.sourceTreeDigest) throw new DesignError('publication_invalid', 'Publication does not describe active catalog source');
   const context = await this.workspace.openProject({ rootPath: project.rootPath });
   if (context.contentRevision !== receipt.contentRevision) throw new DesignError('publication_invalid', 'Opened catalog differs from publication');
   await this.workspace.ensureSnapshot(context.workingCopyId, receipt.contentRevision);
   const index = navigation.get(project.catalogId);
   if (!index) throw new DesignError('publication_invalid', 'Verified navigation is missing');
   this.active.set(context.workingCopyId, { catalog, receipt, ...index });
  }
  if (this.invalid) throw new DesignError('publication_invalid', 'Published source changed during startup validation');
 }
 async close(): Promise<void> { this.statusCache.close(); await this.watcher?.close(); }
 invalidate(): void { this.invalid = true; }
 async guide(): Promise<GuideBundle> {
  await this.metadata();
  if (!this.bundle) throw new DesignError('publication_invalid', 'Verified store guide is unavailable');
  return this.bundle;
 }
 async metadata(workingCopyId?: string): Promise<PublicationMetadata[]> {
  if (this.invalid || !this.receipt) throw new DesignError('publication_invalid', 'Published source changed; verified activation is required');
  const status = await this.readStatus();
  if (status.storeTreeDigest !== this.receipt.sourceTreeDigest || JSON.stringify(status.guide) !== JSON.stringify(this.receipt.guide)) throw new DesignError('publication_invalid', 'Publication cannot relabel the opened store or guide');
  const values: PublicationMetadata[] = [];
  for (const [id, active] of this.active) {
   if (workingCopyId && id !== workingCopyId) continue;
   const catalog = status.catalogs.find(item => item.catalogId === active.catalog.catalogId && item.projectId === active.catalog.projectId);
   if (!catalog || JSON.stringify(catalog.source) !== JSON.stringify(active.catalog.source) || catalog.contentRevision !== active.receipt.contentRevision || catalog.sourceTreeDigest !== active.receipt.sourceTreeDigest || catalog.servedAt !== active.catalog.servedAt) throw new DesignError('publication_invalid', 'Publication status does not describe the opened source');
   const age = Date.now() - Date.parse(status.checkedAt);
   const freshness = status.lastAttempt === 'error' ? 'error' : status.lastAttempt === 'pending' || catalog.observedRevision !== catalog.source.gitCommit ? 'update_pending' : age < 0 || age > 15 * 60_000 ? 'stale' : 'current';
   values.push({ ...catalog, guide: status.guide, storeTreeDigest: status.storeTreeDigest, checkedAt: status.checkedAt, lastAttempt: status.lastAttempt, freshness, ...(status.errorCode ? { errorCode: status.errorCode } : {}) });
  }
  if (workingCopyId && !values.length) throw new DesignError('project_not_registered', 'Published catalog is not registered');
  return values;
 }
 async graphQueryNodes(workingCopyId: string, revision: string): Promise<GraphNode[] | undefined> {
  const metadata = (await this.metadata(workingCopyId))[0];
  const active = this.active.get(workingCopyId);
  // A continuation into another saved revision retains the exhaustive legacy path.
  return metadata?.contentRevision === revision && active ? structuredClone(active.nodes) : undefined;
 }
 async catalogSummary(workingCopyId: string, revision: string): Promise<{ canvases: ProjectCanvasSummary[]; pendingApprovalCount: number } | undefined> {
  const metadata = (await this.metadata(workingCopyId))[0];
  const active = this.active.get(workingCopyId);
  return metadata?.contentRevision === revision && active ? structuredClone(active.summary) : undefined;
 }
 async selectionLocation(workingCopyId: string, artboardId: string, revision: string) {
  const metadata = (await this.metadata(workingCopyId))[0];
  const active = this.active.get(workingCopyId);
  // Historical reads retain their exhaustive saved topology path.
  return metadata?.contentRevision === revision ? active?.navigation.get(artboardId) : undefined;
 }
 async navigationSelection(workingCopyId: string, artboardId: string, revision: string) {
  const metadata = (await this.metadata(workingCopyId))[0];
  const active = this.active.get(workingCopyId);
  if (!metadata || !active || metadata.contentRevision !== revision) throw new DesignError('publication_invalid', 'Navigation revision differs from the active publication');
  return readNavigation(this.workspace, workingCopyId, revision, artboardId, active.navigation);
 }
 async decorate(name: string, data: unknown, input: unknown): Promise<unknown> {
  const metadata = await this.metadata();
  if (name === 'design_list_projects' && data && typeof data === 'object' && 'projects' in data && Array.isArray(data.projects)) return { ...data, projects: data.projects.map((entry: { projectId: string }) => ({ ...entry, publication: metadata.find(item => item.projectId === entry.projectId) })) };
  if (['design_get_context', 'design_query_graph'].includes(name) && data && typeof data === 'object' && 'projectId' in data) {
   const publication = metadata.find(item => item.projectId === data.projectId);
   if (name === 'design_get_context' && 'contentRevision' in data && data.contentRevision !== publication?.contentRevision) {
    const request = input && typeof input === 'object' ? input : {};
    const pinned = 'contentRevision' in request && request.contentRevision === data.contentRevision && 'requestedRevision' in data && data.requestedRevision === data.contentRevision && 'readMode' in data;
    const topologyContinuation = 'detail' in request && request.detail === 'topology'
     && 'cursor' in request && typeof request.cursor === 'string'
     && 'workingCopyId' in request && typeof request.workingCopyId === 'string'
     && 'workingCopyId' in data && request.workingCopyId === data.workingCopyId
     && typeof data.contentRevision === 'string' && 'topology' in data
     && matchesTopologyContinuation(request.cursor, request.workingCopyId, data.contentRevision);
    if (!pinned && !topologyContinuation) throw new DesignError('publication_invalid', 'Current context differs from verified source');
   }
   return { ...data, publication };
  }
  return data;
 }
}
