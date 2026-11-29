import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
const npm = process.env.npm_execpath;
assert(npm, 'Run through npm run pack:smoke');
const directory = await mkdtemp(path.join(tmpdir(), 'helpra-pack-'));
const workspace = path.join(directory, 'workspace');
const screenshot = path.resolve(process.env.DESIGN_SMOKE_SCREENSHOT ?? 'test-results/packed-editor.png');
const env = { ...process.env, CI: 'true', HELPRA_DESIGN_HOME: workspace };
delete env.DESIGN_STATE_DIR;
let editor;
let browser;
const client = new Client({ name: 'package-smoke-test', version: '1.0.0' });
try {
  const { stdout } = await run(process.execPath, [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', directory], { maxBuffer: 4 * 1024 * 1024 });
  const [archive] = JSON.parse(stdout);
  assert(archive);
  const packed = new Set(archive.files.map(file => file.path));
  for (const file of ['LICENSE', 'README.md', 'bin/helpra-design.mjs', 'dist/ui/index.html', 'dist/embed/index.js', 'dist/embed/index.d.ts']) assert(packed.has(file), file);
  assert(![...packed].some(file => /(?:^|\/)(?:\.git|\.system|\.env[^/]*|node_modules|state)(?:\/|$)/.test(file)));
  await run(process.execPath, [npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', path.join(directory, archive.filename)], { cwd: directory, timeout: 180_000 });
  await run(process.execPath, ['--input-type=module', '--eval', "import { connectDesignHost } from '@helpra/design/embed'; if (typeof connectDesignHost !== 'function') process.exit(1)"], { cwd: directory });
  const bin = path.join(directory, 'node_modules', '@helpra', 'design', 'bin', 'helpra-design.mjs');
  const help = await run(process.execPath, [npm, 'exec', '--offline', '--', 'helpra-design', '--help'], { cwd: directory, env });
  assert.match(help.stdout, /orca-bridge/);
  editor = spawn(process.execPath, [bin, 'demo', '--port', '0', '--preview-port', '0'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: editor.stdout });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Packed editor did not become ready')), 45_000);
    editor.once('error', reject);
    editor.once('exit', code => reject(new Error('Packed editor exited with status ' + code)));
    lines.once('line', line => {
      clearTimeout(timer);
      try { resolve(JSON.parse(line)); } catch (error) { reject(error); }
    });
  });
  assert.equal(ready.event, 'ready');
  assert.match(ready.controlOrigin, /^http:\/\/127\.0\.0\.1:/);
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], cwd: directory, env });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert(tools.some(tool => tool.name === 'design_list_projects'));
  const projects = await client.callTool({ name: 'design_list_projects', arguments: {} });
  assert(!projects.isError);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(ready.controlOrigin);
  await page.getByRole('button', { name: 'MCP settings' }).waitFor();
  await mkdir(path.dirname(screenshot), { recursive: true });
  await page.screenshot({ path: screenshot });
  console.log(`Packed editor and stdio MCP passed (${packed.size} entries).`);
} finally {
  await browser?.close();
  await client.close();
  if (editor && editor.exitCode === null && editor.signalCode === null) {
    const exited = new Promise(resolve => editor.once('exit', resolve));
    editor.kill();
    await exited;
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
