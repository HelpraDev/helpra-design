import { mkdtemp, readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDemoProject } from '../../src/project/index.js';
import { loadProject } from '../../src/project/format.js';
import { hashBytes } from '../../src/project/paths.js';
import { treeMembers } from '../../src/publication/digests.js';
import { validateStorePublication } from '../../src/publication/validate-store.js';
import { NATIVE_CATALOGS } from '../../src/publication/store.constants.js';
import type { PublicationStatus, CatalogId } from '../../src/contracts/publication.types.js';
import type { ServerConfiguration } from '../../src/service/server-config.types.js';
const run = promisify(execFile);
export async function serverFixture(prepare?: (root: string, catalog: CatalogId) => Promise<void>) {
 const directory = await mkdtemp(path.join(tmpdir(), 'helpra-published-'));
 const storeRoot = path.join(directory, 'store'); await mkdir(storeRoot);
 const roots = { business: path.join(storeRoot, 'design-catalog/business'), works: path.join(storeRoot, 'design-catalog/works') };
 for (const catalog of ['business', 'works'] as const) {
  const root = roots[catalog]; await createDemoProject(root);
  await writeFile(path.join(root, 'src/coverage-samples.html'), '<!doctype html><title>Static publication fixture</title>');
  const manifest = JSON.parse(await readFile(path.join(root, 'design.manifest.json'), 'utf8')) as Record<string, unknown>;
  manifest.projectId = NATIVE_CATALOGS[catalog].projectId; await writeFile(path.join(root, 'design.manifest.json'), JSON.stringify(manifest));
  const files = (await treeMembers(root, 'design-system')).map(file => ({ path: file.path.slice('design-system/'.length), sha256: file.hash.slice(7), bytes: file.size }));
  const lock = JSON.parse(await readFile(path.join(root, 'design.lock.json'), 'utf8')) as Record<string, unknown>;
  lock.extensions = { sharedDesignSystem: { commit: 'a'.repeat(40), treeSha256: hashBytes(files.map(file => `${file.sha256}  ${file.path}\n`).join('')).slice(7), files } };
  await writeFile(path.join(root, 'design.lock.json'), JSON.stringify(lock));
  await prepare?.(root, catalog);
  const loaded = await loadProject(root), nodes: Record<string, unknown> = {};
  for (const kind of ['canvas', 'page', 'artboard'] as const) for (const entry of (kind === 'canvas' ? loaded.topology.canvases : kind === 'page' ? loaded.topology.pages : loaded.topology.artboards)) nodes[entry.value.id] = { kind, description: `Synthetic ${kind} ${entry.value.name}`, evidence: [{ path: entry.path, hash: hashBytes(await readFile(path.join(root, entry.path))), jsonPointer: '/name' }] };
  const board = loaded.topology.artboards[0]; if (!board) throw new Error('Fixture needs an artboard');
  await writeFile(path.join(root, 'design.graph.json'), JSON.stringify({ schemaVersion: 1, projectId: manifest.projectId, nodes, relations: [], references: [{ id: 'reference-ambiguous', sourceId: board.value.id, kind: 'navigation', status: 'ambiguous', rawTarget: 'unknown.html', evidence: [{ path: board.path, hash: hashBytes(await readFile(path.join(root, board.path))), jsonPointer: '/name' }] }] }));
 }
 await cp(path.join(roots.business, 'design-system'), path.join(storeRoot, 'design-system'), { recursive: true });
 await cp(path.join(process.cwd(), 'skills/helpra-design'), path.join(storeRoot, 'design-catalog/skills/helpra-design'), { recursive: true });
 await writeFile(path.join(storeRoot, '.gitignore'), 'design-catalog/business/.system/\ndesign-catalog/business/exports/\ndesign-catalog/works/.system/\ndesign-catalog/works/exports/\n');
 await writeFile(path.join(storeRoot, 'README.md'), 'Synthetic common Artifacts checkout');
 await writeFile(path.join(storeRoot, 'design-catalog/.gitignore'), 'business/.system/\nbusiness/exports/\nworks/.system/\nworks/exports/\n');
 await writeFile(path.join(storeRoot, 'design-system/.gitlab-ci.yml'), 'stages: [validate]\n');
 const git = async (...args: string[]) => (await run('git', ['-C', storeRoot, ...args])).stdout.trim();
 await git('init', '-b', 'dev'); await git('add', '.');
 await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
 const gitCommit = await git('rev-parse', 'HEAD'), paired = await validateStorePublication(storeRoot, gitCommit);
 const business = paired.catalogs.business, works = paired.catalogs.works, time = new Date().toISOString();
 const status: PublicationStatus = { schemaVersion: 1, checkedAt: time, lastAttempt: 'ok', guide: paired.guide, storeTreeDigest: paired.sourceTreeDigest, catalogs: (['business', 'works'] as CatalogId[]).map(catalogId => ({ catalogId, projectId: paired.catalogs[catalogId].projectId, source: { kind: 'git', repository: 'example-org/design-assets', branch: 'dev', gitCommit }, contentRevision: paired.catalogs[catalogId].contentRevision, sourceTreeDigest: paired.catalogs[catalogId].sourceTreeDigest, servedAt: time, observedRevision: gitCommit })) };
 const publicationFile = path.join(directory, 'status.json'); await writeFile(publicationFile, JSON.stringify(status));
 const server: ServerConfiguration = { storeRoot, bindHost: '127.0.0.1', controlOrigin: 'https://control.example.invalid', previewOrigin: 'https://preview.example.invalid', publicationFile, projects: (['business', 'works'] as CatalogId[]).map(catalogId => ({ catalogId, projectId: NATIVE_CATALOGS[catalogId].projectId, rootPath: roots[catalogId] })) };
 return { directory, roots, storeRoot, paired, git, gitCommit, business, works, status, server, stateDir: path.join(directory, 'state'), token: 'h'.repeat(43), agentToken: 'a'.repeat(43) };
}
