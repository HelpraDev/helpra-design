import { test, expect } from './fixture.js';
import { request } from 'node:http';
import { access, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contextSchema, renderSchema } from './schemas.js';

test('control API rejects invalid bearer, forwarded loopback bypass, preview origin, foreign host and unknown roots', async ({ design }) => {
  const operationUrl = `${design.controlOrigin}/api/operations/design_list_projects`;
  const rejectedHeaders: Record<string, string>[] = [
    { 'Content-Type': 'application/json', Authorization: 'Bearer intentionally-invalid' },
    { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.10' },
  ];
  for (const headers of rejectedHeaders) {
    const response = await fetch(operationUrl, { method: 'POST', headers, body: '{}' });
    expect(response.status).toBe(401);
  }
  const origin = await design.client.request('/api/operations/design_list_projects', {}, { Origin: design.previewOrigin });
  expect(origin.status).toBe(403);
  const foreign = await design.client.request('/api/operations/design_list_projects', {}, { Origin: 'https://untrusted.invalid' });
  expect(foreign.status).toBe(403);
  const hostStatus = await new Promise<number>((resolve, reject) => {
    const probe = request(`${design.controlOrigin}/api/operations/design_list_projects`, { method: 'POST', headers: { Host: 'untrusted.invalid', Authorization: `Bearer ${design.token}`, 'Content-Type': 'application/json' }, timeout: 5000 }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    probe.on('error', reject);
    probe.on('timeout', () => probe.destroy(new Error('Host guard probe timed out')));
    probe.end('{}');
  });
  expect(hostStatus).toBe(403);
  const resource = await fetch(`${design.controlOrigin}/api/resources/unknown`, { headers: { Authorization: 'Bearer intentionally-invalid' } });
  expect(resource.status).toBe(401);
  await design.client.failure('design_get_context', { workingCopyId: 'not-registered' }, 404, ['project_not_registered']);
  const health = await (await design.client.request('/api/health')).text();
  for (const privateValue of [design.token, design.stateDir, design.projectRoot]) expect(health.includes(privateValue)).toBe(false);
});

test('symlink escape cannot read or overwrite an owned outside sentinel', async ({ design }) => {
  const outside = join(design.root, 'outside-sentinel.txt');
  await writeFile(outside, 'outside data must survive');
  await symlink(outside, join(design.projectRoot, 'src/escape.txt'));
  const response = await design.client.request('/api/operations/design_apply_changes', { workingCopyId: design.workingCopyId, operationId: crypto.randomUUID(), expectedRevision: design.contentRevision, changeScope: { kind: 'project' }, changes: [{ path: 'src/escape.txt', expectedHash: null, content: 'overwritten' }] });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^(symlink_escape|path_outside_root)$/) } });
  expect(await readFile(outside, 'utf8')).toBe('outside data must survive');
});

test('project scripts/config are never executed and preview code cannot call control APIs or read credentials', async ({ design, page }) => {
  const marker = join(design.root, 'host-command-executed.txt');
  await writeFile(join(design.projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { preinstall: `touch ${marker}`, build: `touch ${marker}` } }));
  await writeFile(join(design.projectRoot, 'vite.config.js'), `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'executed');export default {};`);
  await design.client.operation('design_open_project', { rootPath: design.projectRoot }, contextSchema);
  const render = await design.client.operation('design_render', { workingCopyId: design.workingCopyId, artboardId: 'artboard-landing-desktop' }, renderSchema);
  expect(render.status).toBe('ready');
  if (!render.previewUrl) throw new Error('Preview omitted URL');
  const previewRequests: string[] = [];
  page.on('request', (request) => { if (new URL(request.url()).origin === design.previewOrigin && request.headers()['authorization']) previewRequests.push('unexpected authorization'); });
  const response = await page.goto(render.previewUrl);
  const csp = response?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("connect-src 'none'");
  const probe = await page.evaluate(async ({ origin }) => {
    const result = { cookie: document.cookie, localStorage: Object.keys(localStorage), apiReadable: false };
    try { const response = await fetch(`${origin}/api/operations/design_list_projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); result.apiReadable = response.ok; } catch { /* CSP or CORS blocks the request. */ }
    return result;
  }, { origin: design.controlOrigin });
  expect(probe).toEqual({ cookie: '', localStorage: [], apiReadable: false });
  expect(previewRequests).toEqual([]);
  expect(await page.locator('html').innerHTML()).not.toContain(design.token);
  expect(await access(marker).then(() => true, () => false)).toBe(false);
  const previewRoot = new URL('.', render.previewUrl);
  for (const privatePath of ['.git/config', '.system/review/threads/example.json', '.env', 'package.json', 'vite.config.js', '%2e%2e/%2e%2e/.env']) {
    const denied = await fetch(new URL(privatePath, previewRoot));
    expect(denied.status, `preview denies ${privatePath}`).toBeGreaterThanOrEqual(400);
  }
});

test('decoded traversal cannot modify a file outside the project', async ({ design }) => {
  for (const path of ['../outside.txt', '/tmp/outside.txt', '%2e%2e/outside.txt', '%252e%252e/outside.txt', 'src/../../outside.txt', 'src\\outside.txt']) {
    await design.client.failure('design_apply_changes', {
      workingCopyId: design.workingCopyId,
      operationId: `escape-${crypto.randomUUID()}`,
      expectedRevision: design.contentRevision,
      changeScope: { kind: 'project' },
      changes: [{ path, expectedHash: null, content: 'unauthorized' }],
    }, 400, ['invalid_input', 'path_outside_root']);
  }
});
