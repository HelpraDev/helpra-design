import { externalResult } from '../../src/service/remote-results.js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { cp, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createDemoProject } from '../../src/project/index.js';
import { createService } from '../../src/service/index.js';
import { systemBrowserResultSchema } from '../../src/contracts/system-browser.schemas.js';
import type { SystemBrowserInput } from '../../src/contracts/system-browser.types.js';
import { hashBytes } from '../../src/project/paths.js';
import { treeMembers, membersDigest } from '../../src/publication/digests.js';
import { SystemArtifacts } from '../../src/render/system-artifacts.js';
import { readSystemBrowserSource } from '../../src/system/browser-source.js';

describe('saved system browser and isolated provider previews', () => {
 let directory: string, root: string, service: Awaited<ReturnType<typeof createService>>, workingCopyId: string, contentRevision: string;
 const actor = { kind: 'agent' as const, trustedLocal: false };
 const call = async (browser: SystemBrowserInput['browser'], revision = contentRevision) => {
  const result = await service.operations.execute('design_get_system', { workingCopyId, contentRevision: revision, browser }, actor);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return systemBrowserResultSchema.parse(result.data);
 };
 beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'helpra-system-browser-')); root = path.join(directory, 'project'); await createDemoProject(root);
  const system = path.join(root, 'design-system');
  const mirror = process.env.HELPRA_SYSTEM_TEST_MIRROR;
  if (mirror) {
   await cp(mirror, system, { recursive: true });
  } else {
   await cp('tests/fixtures/provider-preview', system, { recursive: true });
   await cp('design-system/helpra/tokens.json', path.join(system, 'tokens.json'));
   await cp(path.join(root, 'assets/fonts/inter-latin-wght-normal.woff2'), path.join(system, 'fonts/inter-latin-wght-normal.woff2'));
   await cp(path.join(root, 'assets/helpra-mark.svg'), path.join(system, 'assets/Logos/helpra-mark.svg'));
   await writeFile(path.join(system, 'tokens.css'), '/* Synthetic fixture CSS; no visual fidelity claim. */');
  }
  service = await createService({ stateDir: path.join(directory, 'state'), loopbackAutoAuth: false });
  const context = await service.workspace.openProject({ rootPath: root }); workingCopyId = context.workingCopyId; contentRevision = context.contentRevision;
  await service.workspace.ensureSnapshot(workingCopyId, contentRevision);
 });
 afterAll(async () => { await service?.close(); if (directory) await rm(directory, { recursive: true, force: true }); });
 test('default API stays legacy; saved tokens, inventory and unlisted Cover remain available', async () => {
  expect(await service.operations.execute('design_get_system', { workingCopyId }, actor)).toMatchObject({ ok: true, data: { system: { id: 'system-helpra' }, tokenBuild: { light: {} } } });
  const result = await call({ kind: 'catalog' }); if (result.browser.kind !== 'catalog') throw new Error('Wrong selector');
  expect(result.browser.tokens?.data).toEqual(JSON.parse(await readFile(path.join(root, 'design-system/tokens.json'), 'utf8')));
  const manifest = JSON.parse(await readFile(path.join(root, 'design-system/manifest.json'), 'utf8')) as { components: unknown[] };
  expect(result.browser.manifest?.data).toEqual(manifest);
  expect(result.browser.files.map(({ path, hash, size }) => ({ path, hash, size }))).toEqual(await treeMembers(root, 'design-system'));
  if (!process.env.HELPRA_SYSTEM_TEST_MIRROR) expect(result.browser.previews).toHaveLength(2);
  expect(result.browser.previews.find(preview => preview.name === 'Cover')).toMatchObject({ listed: false, width: 960 });
  expect(result.browser.previews.find(preview => preview.name === 'Button')).toMatchObject({ listed: true, width: 880, height: 76 });
  expect(result.browser.files.some(file => file.mimeType === 'font/woff2')).toBe(true);
  expect(JSON.stringify(result)).not.toContain(directory);
 });
 test('binary resources match saved bytes and deduplicate across requests/restart', async () => {
  const sourceBefore = membersDigest(await treeMembers(root, '', new Set(['.system'])));
  const historyBefore = membersDigest(await treeMembers(root, '.system/history'));
  const catalog = await call({ kind: 'catalog' }); if (catalog.browser.kind !== 'catalog') throw new Error('Wrong selector');
  for (const mimeType of ['font/woff2', 'image/svg+xml']) {
   const file = catalog.browser.files.find(file => file.mimeType === mimeType)!;
   const [first, concurrent] = await Promise.all([call({ kind: 'file', path: file.path }), call({ kind: 'file', path: file.path })]); expect(concurrent).toEqual(first); if (first.browser.kind !== 'file') throw new Error('Wrong selector');
   const repeated = await Promise.all([call({ kind: 'file', path: file.path }), call({ kind: 'file', path: file.path })]); expect(repeated).toEqual([first, first]);
   const resource = await fetch(`${service.controlOrigin}${first.browser.resource.url}`, { headers: { Authorization: `Bearer ${service.agentToken}` } });
   expect((await fetch(`${service.controlOrigin}${first.browser.resource.url}`)).status).toBe(401);
   expect(resource.headers.get('content-disposition')).toContain('attachment'); expect(hashBytes(new Uint8Array(await resource.arrayBuffer()))).toBe(file.hash);
  }
  const preview = await call({ kind: 'preview', previewId: 'components/Button/preview.html', theme: 'light' }); if (preview.browser.kind !== 'preview') throw new Error('Wrong selector');
  const oldUrl = preview.browser.preview.url, oldOrigin = service.previewOrigin;
  const packages = (await readdir(path.join(directory, 'state/system-previews'))).filter(name => !name.endsWith('.json'));
  expect(packages).toHaveLength(1);
  const artifactsBefore = await treeMembers(path.join(directory, 'state/system-previews'));
  await service.close(); service = await createService({ stateDir: path.join(directory, 'state'), loopbackAutoAuth: false });
  expect((await fetch(oldUrl.replace(oldOrigin, service.previewOrigin))).status).toBe(200);
  const again = await call({ kind: 'preview', previewId: 'components/Button/preview.html', theme: 'light' });
  expect(again.browser.kind === 'preview' && new URL(again.browser.preview.url).pathname).toBe(new URL(oldUrl).pathname);
  expect(await treeMembers(path.join(directory, 'state/system-previews'))).toEqual(artifactsBefore);
  expect(membersDigest(await treeMembers(root, '', new Set(['.system'])))).toBe(sourceBefore);
  expect(membersDigest(await treeMembers(root, '.system/history'))).toBe(historyBefore);
 });
 test('saved revisions retain unknown groups and reject escape/missing/corrupt inputs', async () => {
  const tokens = path.join(root, 'design-system/tokens.json'), bytes = await readFile(tokens), json = JSON.parse(bytes.toString()) as Record<string, unknown>;
  json.customFixture = { tokens: { sample: { value: 'saved custom value' } }, path: '/authored/route', rootPath: 'authored source key' }; await writeFile(tokens, JSON.stringify(json));
  const revision = (await service.workspace.revision(workingCopyId)).contentRevision; await service.workspace.ensureSnapshot(workingCopyId, revision);
  const current = await call({ kind: 'catalog' }, revision); expect(externalResult({ ok: true, data: current })).toEqual({ ok: true, data: current }); expect(current.browser.kind === 'catalog' && current.browser.tokens?.data).toHaveProperty('customFixture');
  const old = await call({ kind: 'catalog' }); expect(old.browser.kind === 'catalog' && old.browser.tokens?.data).not.toHaveProperty('customFixture');
  for (const requested of ['../design.lock.json', 'src/client.tsx', '/etc/passwd', 'design-system/.env', 'design-system/missing.txt']) expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision, browser: { kind: 'file', path: requested } }, actor)).toMatchObject({ ok: false });
  expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision, browser: { kind: 'preview', previewId: 'artboard-landing-desktop', theme: 'light' } }, actor)).toMatchObject({ ok: false });
  expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision: `sha256:${'f'.repeat(64)}`, browser: { kind: 'catalog' } }, actor)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } });
  const saved = path.join(root, '.system/history', revision.slice(7), 'files/design-system/tokens.json'); const savedBytes = await readFile(saved); await writeFile(saved, '{}');
  try { expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision: revision, browser: { kind: 'catalog' } }, actor)).toMatchObject({ ok: false, error: { code: 'snapshot_unavailable' } }); } finally { await writeFile(saved, savedBytes); await writeFile(tokens, bytes); }
 });
 test('an existing capability pointer never rebuilds or overwrites missing derived evidence', async () => {
  const artifacts = new SystemArtifacts(path.join(directory, 'state'));
  const source = await readSystemBrowserSource(service.workspace, workingCopyId, contentRevision), saved = await artifacts.ensure(source);
  const root = path.join(directory, 'state/system-previews'), target = path.join(root, saved.capability), retained = path.join(directory, 'retained-package');
  const pointer = path.join(root, `${source.systemDigest.slice(7)}.json`), bytes = await readFile(pointer);
  await rename(target, retained);
  try {
   await expect(artifacts.ensure(source)).rejects.toThrow();
   expect(await readFile(pointer)).toEqual(bytes);
   expect((await readdir(root)).filter(name => !name.endsWith('.json'))).toEqual([]);
  } finally { await rename(retained, target); }
 });
 test('saved-member symlink escapes are rejected before any outside bytes are read', async () => {
  const filename = path.join(root, '.system/history', contentRevision.slice(7), 'files/design-system/system.json'), bytes = await readFile(filename);
  const outside = path.join(directory, 'outside-fixture.txt'); await writeFile(outside, 'outside synthetic source');
  await rm(filename); await symlink(outside, filename);
  try { expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision, browser: { kind: 'catalog' } }, actor)).toMatchObject({ ok: false, error: { code: 'symlink_escape' } }); }
  finally { await rm(filename); await writeFile(filename, bytes); }
 });
 test('oversized saved system members fail before artifact copying', async () => {
  const filename = path.join(root, 'design-system/large-fixture.txt');
  try {
   await writeFile(filename, Buffer.alloc(16 * 1024 * 1024 + 1, 32));
   const revision = (await service.workspace.revision(workingCopyId)).contentRevision; await service.workspace.ensureSnapshot(workingCopyId, revision);
   expect(await service.operations.execute('design_get_system', { workingCopyId, contentRevision: revision, browser: { kind: 'catalog' } }, actor)).toMatchObject({ ok: false, error: { code: 'resource_limit' } });
  } finally { await rm(filename, { force: true }); }
 });
 test('real packaged Button executes only on preview origin in both themes with closed assets', async () => {
  const browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
   const page = await browser.newPage(), requests: string[] = [], errors: string[] = [];
   page.on('request', request => requests.push(request.url())); page.on('pageerror', error => errors.push(error.message));
   for (const theme of ['light', 'dark'] as const) {
    const result = await call({ kind: 'preview', previewId: 'components/Button/preview.html', theme }); if (result.browser.kind !== 'preview') throw new Error('Wrong selector');
    const url = result.browser.preview.url, response = await page.goto(url, { waitUntil: 'networkidle' });
    expect(response?.headers()['content-security-policy']).toContain("connect-src 'none'"); expect(response?.headers()['content-security-policy']).toContain('sandbox');
    expect(await page.locator('button').count()).toBeGreaterThan(2); expect(await page.locator('html').getAttribute('data-theme')).toBe(theme);
    expect(await page.evaluate(() => (window as unknown as { React: { version: string } }).React.version)).toBe('18.3.1');
    const scroller = await page.evaluate(() => {
     const shell = document.createElement('div');
     shell.className = 'helpra-shell';
     const region = document.createElement('div');
     region.style.cssText = 'width: 50px; height: 50px; overflow: auto';
     const content = document.createElement('div');
     content.style.cssText = 'width: 100px; height: 100px';
     region.append(content);
     shell.append(region);
     document.body.append(shell);
     const style = getComputedStyle(region);
     const button = getComputedStyle(region, '::-webkit-scrollbar-button');
     const result = {
      standard: [style.scrollbarWidth, style.scrollbarColor], button: [button.display, button.width, button.height],
      gutters: [region.offsetWidth - region.clientWidth, region.offsetHeight - region.clientHeight],
     };
     shell.remove();
     return result;
    });
    expect(scroller).toEqual({ standard: ['auto', 'auto'], button: ['none', '0px', '0px'], gutters: [6, 6] });
    const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
     const wire = request(url, { headers: { Host: 'foreign.invalid' } }, response => { response.resume(); resolve(response.statusCode); });
     wire.on('error', reject); wire.end();
    });
    expect(foreignHost).toBe(403);
    expect((await fetch(url + '?token=x')).status).toBe(400); expect((await fetch(url, { method: 'POST' })).status).toBe(405);
    expect((await fetch(url.replace('/components/Button/preview.html', '/%2e%2e/design.lock.json'))).status).toBe(404);
   }
   expect(errors).toEqual([]); expect(requests.every(url => url.startsWith(service.previewOrigin + '/system-previews/'))).toBe(true);
  } finally { await browser.close(); }
 });
});
