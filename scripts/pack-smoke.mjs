import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { checkScreenBuildCrash, screenBuildFault } from '../tests/fixtures/screen-build-crash.ts';
import { privateReleaseMaterial, publicTextFile } from '../tests/fixtures/public-release.ts';

const run = promisify(execFile);
const npm = process.env.npm_execpath;
assert(npm, 'Run through npm run pack:smoke');
const directory = await mkdtemp(path.join(tmpdir(), 'helpra-pack-'));
const workspace = path.join(directory, 'workspace');
const screenshot = path.resolve(process.env.DESIGN_SMOKE_SCREENSHOT ?? 'test-results/packed-editor.png');
const env = { ...process.env, CI: 'true', HELPRA_DESIGN_HOME: workspace };
delete env.DESIGN_STATE_DIR;
let editor;
let external;
let bridge;
let browser;
const client = new Client({ name: 'package-smoke-test', version: '1.0.0' });

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function ready(child, label) {
  const lines = createInterface({ input: child.stdout });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} did not become ready`)), 45_000);
      const failed = (error) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(`${label} exited with status ${error}`));
      };
      child.once('error', failed);
      child.once('exit', failed);
      lines.once('line', line => {
        clearTimeout(timer);
        try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
      });
    });
  } finally { lines.close(); }
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await exited; } finally { clearTimeout(timer); }
}

function externalRequest(port, host, path, { method = 'GET', body, ...headers } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method,
      headers: { Host: host, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', bytes => chunks.push(bytes));
      response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.once('error', reject);
    });
    outgoing.once('error', reject);
    outgoing.setTimeout(5000, () => outgoing.destroy(new Error('Packed external request timed out')));
    outgoing.end(body);
  });
}

async function externalOperation(port, origin, cookie, csrfToken, name, input) {
  const response = await externalRequest(port, new URL(origin).host, `/api/operations/${name}`, {
    method: 'POST', body: JSON.stringify(input), Cookie: cookie, Origin: origin,
    'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken,
  });
  assert.equal(response.status, 200, name);
  const result = JSON.parse(response.body);
  assert.equal(result.ok, true, name);
  return result.data;
}

function cliErrorCode(stderr) {
  const record = stderr.split(/\r?\n/).findLast(line => line.startsWith('{"ok":false,'));
  assert(record, 'Expected a structured CLI failure');
  return JSON.parse(record).error.code;
}

async function auditPackedScreens(installed, packed) {
  for (const file of packed) {
    if (!publicTextFile.test(file)) continue;
    assert.doesNotMatch(await readFile(path.join(installed, file), 'utf8'), privateReleaseMaterial, file);
  }
  const { createSkeleton } = await import(pathToFileURL(path.join(installed, 'dist/project/demo.js')).href);
  const root = path.join(directory, 'portable-project');
  const bin = path.join(installed, 'bin/helpra-design.mjs');
  await createSkeleton(root, 'Packed portable project');
  const filename = path.join(root, 'components/screen-constants.json');
  const source = await readFile(filename, 'utf8');
  assert.doesNotMatch(source, privateReleaseMaterial, filename);
  const constants = JSON.parse(source);
  assert.equal(constants['size.message-column-max-width'], '760px');
  const css = path.join(root, 'src/screen.css');
  const html = path.join(root, 'src/screens/overview.html');
  await writeFile(html + '.screen.json', JSON.stringify({
    schemaVersion: 1, body: [{ use: 'helpra.document', slots: [[{ use: 'helpra.heading', slots: [['Packed overview']] }]] }],
  }));
  await writeFile(css + '.tokens.json', JSON.stringify({ schemaVersion: 1, template: '.message{max-width:[[hd-token:size.message-column-max-width]]}' }));
  const build = (...args) => run(process.execPath, [bin, 'build-screens', root, ...args], { cwd: directory, env });
  await build();
  assert.equal(await readFile(css, 'utf8'), '.message{max-width:760px}');
  assert.match(await readFile(html, 'utf8'), /Packed overview/);
  constants['size.message-column-max-width'] = '740px';
  await writeFile(filename, JSON.stringify(constants));
  await assert.rejects(build('--check'), { code: 1, stdout: /1 stale output/ });
  await build();
  assert.equal(await readFile(css, 'utf8'), '.message{max-width:740px}');
  assert.match((await build('--check')).stdout, /2 current output/);
  await checkScreenBuildCrash(root, (args, fault) => run(process.execPath, [
    ...(fault ? ['--import', screenBuildFault] : []), bin, 'build-screens', root, ...args,
  ], { cwd: directory, env: { ...env, HELPRA_TEST_SCREEN_BUILD_FAULT: fault && JSON.stringify(fault) } }));
  console.log('Packed source audit, createSkeleton and crash recovery in the installed build-screens command passed.');
  return root;
}

try {
  const { stdout } = await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', directory], { maxBuffer: 4 * 1024 * 1024 });
  const [archive] = JSON.parse(stdout);
  assert(archive);
  const packed = new Set(archive.files.map(file => file.path));
  for (const file of ['LICENSE', 'README.md', 'bin/helpra-design.mjs', 'docs/orca-integration.md', 'docs/t3-code-integration.md',
    'dist/service/cli.js', 'dist/service/cli/build-screens.js', 'dist/service/daemon-entry.js', 'dist/service/external/store-worker.js',
    'dist/service/external/git/askpass-client.mjs', 'dist/render/vite-worker.js',
    'dist/project/demo-assets/fonts/inter-cyrillic-wght-normal.woff2', 'templates/native-components/tsconfig.json',
    'docs/external.md', 'dist/external/external.html', 'dist/ui/index.html', 'dist/embed/index.js', 'dist/embed/index.d.ts']) assert(packed.has(file), file);
  assert(![...packed].some(file => /(?:^|\/)(?:\.git|\.system|\.env[^/]*|node_modules|state)(?:\/|$)/.test(file)));
  await run(process.execPath, [npm, 'install', '--no-audit', '--no-fund', '--no-package-lock', path.join(directory, archive.filename)], { cwd: directory, timeout: 180_000 });
  const ui = path.join(directory, 'node_modules', '@helpra', 'ui');
  for (const file of ['dist/index.js', 'dist/primitives/index.js', 'dist/tokens.css', 'dist/styles.css', 'fonts/OFL.txt']) {
    assert((await stat(path.join(ui, file))).isFile(), file);
  }
  for (const dependency of ['tsx', 'esbuild']) await assert.rejects(stat(path.join(directory, 'node_modules', dependency)), { code: 'ENOENT' });
  await run(process.execPath, ['--input-type=module', '--eval', "import { connectDesignHost } from '@helpra/design/embed'; if (typeof connectDesignHost !== 'function') process.exit(1)"], { cwd: directory });
  const installed = path.join(directory, 'node_modules', '@helpra', 'design');
  const portableProject = await auditPackedScreens(installed, packed);
  const bin = path.join(installed, 'bin/helpra-design.mjs');
  const help = await run(process.execPath, [npm, 'exec', '--offline', '--', 'helpra-design', '--help'], { cwd: directory, env });
  assert.match(help.stdout, /orca-bridge/);
  assert.match(help.stdout, /--external/);
  const externalState = path.join(directory, 'external-state');
  for (const args of [
    ['@helpra/design', '--external'],
    ['helpra-design', 'start', '--external', '--public-origin', 'https://design.example.test'],
  ]) {
    await assert.rejects(run(process.execPath, [npm, 'exec', '--offline', '--', ...args, '--state-dir', externalState], {
      cwd: directory, env, timeout: 45_000,
    }), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.equal(cliErrorCode(error.stderr), 'external_setup_incomplete');
      return true;
    });
    assert((await stat(path.join(externalState, 'design.sqlite'))).isFile());
  }
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
  const origin = 'https://design.example.test';
  const host = new URL(origin).host;
  const account = { name: 'Packed fixture', email: 'admin@example.test', password: 'packed synthetic password' };
  const adminFile = path.join(externalState, 'bootstrap-admin.json');
  await writeFile(adminFile, JSON.stringify(account), { mode: 0o600, flag: 'wx' });
  const externalArgs = ['--external', '--state-dir', externalState];
  external = spawn(process.execPath, [bin, ...externalArgs, '--tls-mode', 'proxy', '--proxy-control-port', String(controlPort),
    '--proxy-preview-port', String(previewPort), '--bootstrap-admin-file', adminFile], { cwd: directory, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const externalReady = await ready(external, 'Packed external service');
  assert.equal(externalReady.controlOrigin, origin);
  assert.equal((await externalRequest(controlPort, host, '/login')).status, 200);
  assert.equal((await externalRequest(previewPort, 'preview.design.example.test', '/login')).status, 404);
  const csrf = await externalRequest(controlPort, host, '/api/auth/session');
  const cookie = csrf.headers['set-cookie'][0].split(';')[0];
  const login = await externalRequest(controlPort, host, '/api/auth/session', {
    method: 'POST', body: JSON.stringify({ email: account.email, password: account.password }),
    Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': JSON.parse(csrf.body).csrfToken,
  });
  assert.equal(login.status, 200);
  const signedIn = JSON.parse(login.body);
  assert.equal(signedIn.user.globalRole, 'Admin');
  const authenticated = login.headers['set-cookie'].find(cookie => cookie.startsWith('__Host-hd_ext_session=')).split(';')[0];
  const project = await externalOperation(controlPort, origin, authenticated, signedIn.csrfToken, 'design_create_project', {
    name: 'Packed project', template: 'demo', operationId: 'packed-project',
  });
  const system = await externalOperation(controlPort, origin, authenticated, signedIn.csrfToken, 'design_create_design_system', {
    name: 'Packed design system', preset: 'minimal-dtcg', seedFonts: false,
  });
  await stop(external);
  await rm(adminFile);
  const restoredState = path.join(directory, 'restored-external-state');
  await cp(externalState, restoredState, { recursive: true, force: false, errorOnExist: true });
  external = spawn(process.execPath, [bin, 'start', '--external', '--state-dir', restoredState, '--bootstrap-admin-file', adminFile],
    { cwd: directory, env, stdio: ['ignore', 'pipe', 'inherit'] });
  assert.equal((await ready(external, 'Restored packed external service')).mode, 'external');
  const restored = await externalRequest(controlPort, host, '/api/auth/session', { Cookie: authenticated });
  assert.equal(JSON.parse(restored.body).user.name, account.name);
  const restoredProject = await externalOperation(controlPort, origin, authenticated, signedIn.csrfToken, 'design_get_context', {
    workingCopyId: project.workingCopyId,
  });
  assert.equal(restoredProject.contentRevision, project.contentRevision);
  const { systems } = await externalOperation(controlPort, origin, authenticated, signedIn.csrfToken, 'design_list_design_systems', {});
  assert(systems.some(item => item.systemId === system.systemId && item.available));
  await stop(external);

  const servedState = path.resolve(path.dirname(bin), '../dist/ui/external-state');
  await assert.rejects(run(process.execPath, [bin, '--external', '--state-dir', servedState], { cwd: directory, env }), error => {
    assert.equal(error.code, 1);
    assert.equal(cliErrorCode(error.stderr), 'external_state_conflict');
    return true;
  });
  await assert.rejects(stat(servedState), { code: 'ENOENT' });
  editor = spawn(process.execPath, [bin, 'demo', '--port', '0', '--preview-port', '0'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const editorReady = await ready(editor, 'Packed editor');
  assert.equal(editorReady.event, 'ready');
  assert.match(editorReady.controlOrigin, /^http:\/\/127\.0\.0\.1:/);
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], cwd: directory, env });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert(tools.some(tool => tool.name === 'design_list_projects'));
  for (const { name, description } of tools) {
    assert(description?.trim().length >= 20 && !description.includes('Helpra Design operation:'), name);
  }
  const projects = await client.callTool({ name: 'design_list_projects', arguments: {} });
  assert(!projects.isError);
  const { workingCopyId } = JSON.parse(projects.content[0].text).data.projects[0];
  const brief = await client.callTool({ name: 'design_get_project_brief', arguments: { workingCopyId, maxReferenceImages: 0 } });
  assert(!brief.isError, brief.content[0].text);
  const { data: summary } = JSON.parse(brief.content[0].text);
  assert.equal(summary.view, 'authoring');
  assert.equal(summary.project.workingCopyId, workingCopyId);
  assert(summary.designSystem.tokenFiles.length > 0);
  assert.deepEqual(summary.referenceScreens, []);
  const rendered = await client.callTool({ name: 'design_render', arguments: { workingCopyId, artboardId: 'artboard-app-desktop' } });
  assert(!rendered.isError, rendered.content[0].text);
  assert(JSON.parse(rendered.content[0].text).data.renderId);
  const callPacked = async (...args) => JSON.parse((await run(process.execPath, [bin, ...args], { cwd: directory, env })).stdout).data;
  const portable = await callPacked('open', portableProject);
  const inputFile = path.join(directory, 'composition-input.json');
  const projectInput = { workingCopyId: portable.workingCopyId, contentRevision: portable.contentRevision };
  await writeFile(inputFile, JSON.stringify({ ...projectInput, view: 'legacy', maxSamples: 1, includeTokens: false }));
  const composition = await callPacked('call', 'design_get_project_brief', '--input', inputFile);
  assert.equal(composition.screenComposition.constantsPath, 'components/screen-constants.json');
  await writeFile(inputFile, JSON.stringify(projectInput));
  const validation = await callPacked('call', 'design_validate', '--input', inputFile);
  assert(validation.passed, JSON.stringify(validation.checks));
  console.log('Packed CLI project brief and validation passed on the rebuilt project.');
  bridge = spawn(process.execPath, [bin, 'bridge'], { cwd: directory, env, stdio: ['ignore', 'ignore', 'pipe'] });
  const heartbeat = path.join(workspace, 'state', 'local-ide-bridge.json');
  const deadline = Date.now() + 15000;
  while (!await stat(heartbeat).catch(() => undefined)) {
    if (bridge.exitCode !== null || Date.now() > deadline) throw new Error('Packed bridge did not register');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(JSON.parse(await readFile(heartbeat, 'utf8')).origin, editorReady.controlOrigin);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(editorReady.controlOrigin);
  await page.getByTestId('home-mcp-settings-btn').waitFor();
  await mkdir(path.dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot });
  console.log(`Packed editor, ${tools.length} stdio MCP tools, project brief, external Admin login and cold restore passed (${packed.size} entries).`);
} finally {
  await browser?.close();
  await client.close();
  await stop(bridge);
  await Promise.all([stop(editor), stop(external)]);
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
