import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { readFile, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { serverFixture } from './server-harness.js';
import { publicationStatusSchema } from '../../src/publication/schemas.js';
import { validatePublication } from '../../src/publication/validate.js';
import { validateStorePublication } from '../../src/publication/validate-store.js';
import { readGuideBundle } from '../../src/guide/bundle.js';
import { createService } from '../../src/service/index.js';
import { readServerConfiguration } from '../../src/service/server-config.js';
import { validateOrigins } from '../../src/contracts/origins.js';
import { externalResult } from '../../src/service/remote-results.js';
import { DesignError } from '../../src/contracts/common.js';
import { failure } from '../../src/service/results.js';
import { GUIDE_URI } from '../../src/guide/guide.constants.js';
import { STORE_GUIDE_PATH } from '../../src/publication/store.constants.js';

describe('verified publication and explicit server startup', () => {
 let f: Awaited<ReturnType<typeof serverFixture>>;
 beforeAll(async () => { f = await serverFixture(); });
 afterAll(async () => { if (f) await rm(f.directory, { recursive: true, force: true }); });
 test('guide tool uses the published bundle and fails closed on guide identity drift or unavailable publication', async () => {
  const service = await createService(f);
  const expected = await readGuideBundle(path.join(f.storeRoot, STORE_GUIDE_PATH), f.gitCommit);
  const originalStatus = await readFile(f.server.publicationFile);
  try {
   for (const kind of ['agent', 'human'] as const) expect(await service.operations.execute('design_get_guide', { view: 'full' }, { kind, trustedLocal: false })).toEqual({ ok: true, data: { uri: GUIDE_URI, mimeType: 'text/markdown', guide: expected.identity, text: expected.text, view: 'full' } });
   const changed = structuredClone(f.status);
   changed.guide.sha256 = `sha256:${'f'.repeat(64)}`;
   await writeFile(f.server.publicationFile, JSON.stringify(changed));
   expect(await service.operations.execute('design_get_guide', {}, { kind: 'agent', trustedLocal: false })).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
   await rm(f.server.publicationFile);
   expect(await service.operations.execute('design_get_guide', {}, { kind: 'human', trustedLocal: false })).toMatchObject({ ok: false, error: { code: 'service_unavailable' } });
  } finally { await service.close(); await writeFile(f.server.publicationFile, originalStatus); }
 });
 test('receipts bind source HEAD, preserve full history and detect tampering without repair', async () => {
  await expect(validatePublication(f.roots.business, f.business.projectId, 'b'.repeat(40))).rejects.toMatchObject({ code: 'publication_invalid' });
  const service = await createService(f);
  const entries = await service.workspace.listWorkingCopies();
  const works = entries.find(entry => entry.projectId === f.works.projectId); if (!works) throw new Error('No fixture project');
  const snapshot = await service.workspace.ensureSnapshot(works.workingCopyId, f.works.contentRevision);
  await service.close();
  const receipt = await validatePublication(f.roots.works, f.works.projectId);
  expect(receipt.history.snapshots).toBe(1); expect(receipt.sourceTreeDigest).toBe(f.works.sourceTreeDigest);
  const saved = path.join(f.roots.works, '.system/history', snapshot.contentRevision.slice(7), 'files', snapshot.files[0]!.path);
  const bytes = await readFile(saved); await writeFile(saved, 'corrupt');
  try { await expect(validatePublication(f.roots.works, f.works.projectId)).rejects.toMatchObject({ code: 'snapshot_unavailable' }); expect(await readFile(saved, 'utf8')).toBe('corrupt'); }
  finally { await writeFile(saved, bytes); }
  const filename = path.join(f.roots.business, 'src', 'extra.txt'); await writeFile(filename, 'not committed');
  try { await expect(validatePublication(f.roots.business, f.business.projectId, f.gitCommit)).rejects.toMatchObject({ code: 'publication_invalid' }); }
  finally { await rm(filename); }
 });
 test('restart reopens exactly two stable roots and reports truthful freshness', async () => {
  let service = await createService(f);
  const first = await service.workspace.listWorkingCopies(); await service.close();
  service = await createService(f);
  try {
   expect((await service.workspace.listWorkingCopies()).map(entry => entry.workingCopyId)).toEqual(first.map(entry => entry.workingCopyId));
   const actor = { kind: 'agent' as const, trustedLocal: false };
   const list = await service.operations.execute('design_list_projects', {}, actor); if (!list.ok) throw new Error('List failed');
   expect(list.data.projects.map(entry => entry.publication?.freshness)).toEqual(['current', 'current']);
   const status = structuredClone(f.status); status.checkedAt = new Date(Date.now() - 16 * 60_000).toISOString(); await writeFile(f.server.publicationFile, JSON.stringify(status));
   const stale = await service.operations.execute('design_list_projects', {}, actor); expect(stale).toMatchObject({ ok: true, data: { projects: [{ publication: { freshness: 'stale' } }, { publication: { freshness: 'stale' } }] } });
   status.lastAttempt = 'error'; status.errorCode = 'fetch_failed'; await writeFile(f.server.publicationFile, JSON.stringify(status));
   expect(await service.operations.execute('design_list_projects', {}, actor)).toMatchObject({ ok: true, data: { projects: [{ publication: { freshness: 'error', source: { gitCommit: f.gitCommit } } }, {}] } });
   status.catalogs[0]!.contentRevision = `sha256:${'b'.repeat(64)}`; await writeFile(f.server.publicationFile, JSON.stringify(status));
   expect(await service.operations.execute('design_list_projects', {}, actor)).toMatchObject({ ok: false, error: { code: 'publication_invalid' } });
  } finally { await service.close(); await writeFile(f.server.publicationFile, JSON.stringify(f.status)); }
 });
 test('startup rejects unrelated registry entries, unsafe mirror links and wrong source publication', async () => {
  const stateDir = path.join(f.directory, 'unexpected-state'); await mkdir(stateDir);
  await writeFile(path.join(stateDir, 'registry.json'), JSON.stringify({ schemaVersion: 1, entries: [{ workingCopyId: 'wc-foreign', projectId: 'project-foreign', rootPath: f.directory, lastOpenedAt: new Date().toISOString() }] }));
  await expect(createService({ ...f, stateDir })).rejects.toMatchObject({ code: 'publication_invalid' });
  const link = path.join(f.roots.works, 'design-system', 'unsafe.txt'); await symlink('/etc/passwd', link);
  try { await expect(validatePublication(f.roots.works, f.works.projectId)).rejects.toMatchObject({ code: 'symlink_escape' }); } finally { await rm(link); }
  const status = structuredClone(f.status); status.catalogs[1]!.sourceTreeDigest = `sha256:${'c'.repeat(64)}`; await writeFile(f.server.publicationFile, JSON.stringify(status));
  try { await expect(createService(f)).rejects.toThrow(); } finally { await writeFile(f.server.publicationFile, JSON.stringify(f.status)); }
 });
 test.each(['catalog', 'system', 'root'] as const)('portable %s metadata outside contentRevision invalidates cached publication', async (area) => {
  const service = await createService(f);
  const filename = path.join(area === 'catalog' ? f.roots.works : area === 'system' ? path.join(f.storeRoot, 'design-system') : f.storeRoot, 'publication-metadata.txt');
  try {
   await writeFile(filename, 'metadata outside declared revision');
   await vi.waitFor(async () => { expect(await service.operations.execute('design_list_projects', {}, { kind: 'agent', trustedLocal: false })).toMatchObject({ ok: false, error: { code: 'publication_invalid' } }); }, { timeout: 3000 });
  } finally { await service.close(); await rm(filename, { force: true }); }
 });
 test('publication authority accepts only the canonical Artifacts payload repository', () => {
  expect(publicationStatusSchema.safeParse(f.status).success).toBe(true);
  for (const repository of ['helpra/design-catalog', 'helpra/frontend']) {
   const oldSource = JSON.parse(JSON.stringify(f.status).replaceAll('example-org/design-assets', repository)) as unknown;
   expect(publicationStatusSchema.safeParse(oldSource).success).toBe(false);
  }
 });
 test('common checkout binds shared source and docs while native revisions and guide bytes stay portable', async () => {
  const candidate = await serverFixture();
  try {
   await expect(validateStorePublication(path.join(candidate.storeRoot, 'design-catalog'), candidate.gitCommit)).rejects.toMatchObject({ code: 'publication_invalid' });
   const systemFile = path.join(candidate.storeRoot, 'design-system/system.json'); await writeFile(systemFile, (await readFile(systemFile, 'utf8')) + '\n');
   await writeFile(path.join(candidate.storeRoot, 'README.md'), 'Updated common checkout documentation');
   await candidate.git('add', 'design-system/system.json', 'README.md');
   await candidate.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'shared source and docs');
   const gitCommit = await candidate.git('rev-parse', 'HEAD'), receipt = await validateStorePublication(candidate.storeRoot, gitCommit);
   expect(receipt.repository).toBe('example-org/design-assets'); expect(receipt.sourceTreeDigest).not.toBe(candidate.paired.sourceTreeDigest);
   for (const catalog of ['business', 'works'] as const) {
    expect(receipt.catalogs[catalog].contentRevision).toBe(candidate.paired.catalogs[catalog].contentRevision);
    expect(receipt.catalogs[catalog].sourceTreeDigest).toBe(candidate.paired.catalogs[catalog].sourceTreeDigest);
    expect(receipt.catalogs[catalog].system.gitCommit).toBe('a'.repeat(40));
   }
   expect(receipt.guide).toEqual({ version: `git:${gitCommit}`, sha256: candidate.paired.guide.sha256 });
   expect(receipt.guide.sha256).toBe((await readGuideBundle(path.join(process.cwd(), 'skills/helpra-design'))).identity.sha256);
   await rm(path.join(candidate.storeRoot, 'design-system'), { recursive: true });
   await expect(validateStorePublication(candidate.storeRoot, gitCommit)).rejects.toMatchObject({ code: 'publication_invalid', message: 'Shared system source is missing' });
  } finally { await rm(candidate.directory, { recursive: true, force: true }); }
 });
 test('server env is explicit, HTTPS origins exact, secrets stable and distinct', async () => {
  for (const origin of ['http://control.example.invalid', 'https://control.example.invalid/path', 'https://user@control.example.invalid', 'https://control.example.invalid?token=x']) expect(() => validateOrigins({ controlOrigin: origin, previewOrigin: f.server.previewOrigin }, 'server')).toThrow();
  expect(() => validateOrigins({ controlOrigin: f.server.previewOrigin, previewOrigin: f.server.previewOrigin }, 'server')).toThrow();
  await expect(readServerConfiguration({})).rejects.toThrow();
  const secrets = path.join(f.directory, 'human-token'); const agent = path.join(f.directory, 'agent-token'); const projects = path.join(f.directory, 'projects.json');
  await writeFile(secrets, f.token + '\n'); await writeFile(agent, f.agentToken + '\n'); await writeFile(projects, JSON.stringify({ schemaVersion: 1, projects: f.server.projects }));
  const environment = { DESIGN_STATE_DIR: f.stateDir, DESIGN_STORE_ROOT: f.storeRoot, DESIGN_BIND_HOST: '127.0.0.1', DESIGN_CONTROL_PORT: '4310', DESIGN_PREVIEW_PORT: '4311', DESIGN_CONTROL_ORIGIN: f.server.controlOrigin, DESIGN_PREVIEW_ORIGIN: f.server.previewOrigin, DESIGN_HUMAN_TOKEN_FILE: secrets, DESIGN_MCP_TOKEN_FILE: agent, DESIGN_PROJECTS_FILE: projects, DESIGN_PUBLICATION_FILE: f.server.publicationFile };
  expect(await readServerConfiguration(environment)).toMatchObject({ token: f.token, agentToken: f.agentToken, server: f.server });
  await writeFile(agent, f.token); await expect(readServerConfiguration(environment)).rejects.toThrow('differ');
 });
 test('external errors and success diagnostics redact host paths and raw causes', () => {
  const result = externalResult(failure(new DesignError('capture_unavailable', 'Host /home/private/token failed', { reason: '/data/private', stack: 'credential' })));
  expect(JSON.stringify(result)).not.toMatch(/private|credential|\/home|\/data/);
  const success = externalResult({ ok: true, data: { rootPath: '/data/private', warnings: [{ code: 'build_failed', message: 'Failure /home/private/secret', path: '/tmp/file' }], files: [{ path: 'src/demo.ts', content: 'const value = "/normal/source";' }] } });
  expect(success).toMatchObject({ ok: true, data: { warnings: [{ code: 'build_failed', path: '[redacted]' }], files: [{ content: 'const value = "/normal/source";' }] } });
  expect(JSON.stringify(success)).not.toMatch(/private|secret|\/home|\/tmp/);
  expect(externalResult({ ok: true, data: { warnings: [{ code: 'mapping_incomplete', message: 'Dynamic mappings remain unknown.', path: 'src/view.ts' }], anchorStatus: { reason: 'Stable target is absent' } } })).toEqual({ ok: true, data: { warnings: [{ code: 'mapping_incomplete', message: 'Dynamic mappings remain unknown.', path: 'src/view.ts' }], anchorStatus: { reason: 'Stable target is absent' } } });
 });
});
