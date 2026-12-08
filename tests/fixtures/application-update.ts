import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, vi } from 'vitest';
import { ensurePrivateDirectory } from '../../src/service/external/private-storage.js';
import { cli, freePort } from './external-network.js';

const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
const designTokens = fileURLToPath(new URL('../../design-system/helpra/tokens.json', import.meta.url));
export const installedModule = pathToFileURL(path.join(dist, 'service', 'installed-application.js')).href;
export const storageModule = pathToFileURL(path.join(dist, 'service', 'application-update-storage.js')).href;
export const ownersModule = pathToFileURL(path.join(dist, 'service', 'application-update-owners.js')).href;
const daemon = path.join(dist, 'service', 'daemon-entry.js');
const execute = promisify(execFile);
export const release = '1.11.0';
export const selectedRelease = '1.10.0';

export const copyStagedRuntime = `
function copyStagedRuntime(design) {
  fs.cpSync(${JSON.stringify(dist)}, path.join(design, 'dist'), { recursive: true });
  const dependencies = ${JSON.stringify(path.resolve(dist, '../node_modules'))};
  const localModules = path.join(design, 'node_modules');
  fs.mkdirSync(localModules, { recursive: true });
  for (const name of ['zod', 'unicode-case-folding', 'koffi', 'lucide-react']) {
    fs.symlinkSync(path.join(dependencies, name), path.join(localModules, name), 'junction');
  }
}
`;

const candidate = `
  import './application-slot-lease.js';
  import '../render/runtime-tooltip-tokens.js';
  import { appendFileSync, existsSync, readFileSync } from 'node:fs';
  import { createServer } from 'node:http';
  import path from 'node:path';
  import { setTimeout as delay } from 'node:timers/promises';
  import { tryAcquireFileLease } from '../project/file-lease.js';
  import { announceApplicationReady } from './application-update.js';
  const { version, recipe } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)));
  const [root, , controlPort] = process.argv.slice(2);
  const directory = path.join(root, 'state', 'application-updates');
  const marker = path.join(directory, 'active-version');
  const selected = () => existsSync(marker) ? readFileSync(marker, 'utf8') : null;
  const receipt = path.join(directory, version, 'installation.json');
  const installId = existsSync(receipt) ? JSON.parse(readFileSync(receipt)).installId : null;
  const event = (kind, extra = {}) => appendFileSync(path.join(root, 'events'), JSON.stringify({ kind, installId, ...extra }) + '\\n');
  event('candidate', { pid: process.pid, selected: selected() });
  if (recipe.startsWith('gate')) while (!existsSync(path.join(root, 'allow-ready'))) await delay(25);
  if (recipe === 'crash' || recipe === 'gate-crash') process.exit(17);
  const releaseDaemon = await tryAcquireFileLease(path.join(root, 'state', 'daemon.lock.lease'));
  if (!releaseDaemon) throw new Error('The fixture daemon lease is unavailable');
  process.once('exit', releaseDaemon);
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ service: 'helpra-design', version }));
  });
  await new Promise(resolve => server.listen(Number(controlPort), '127.0.0.1', resolve));
  event('ready', { selected: selected() });
  announceApplicationReady();
`;

const npm = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
${copyStagedRuntime}
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
const version = /^@helpra\\/design@(\\d+\\.\\d+\\.\\d+)$/.exec(args.at(-1))?.[1];
if (!prefix || !version || !args.includes('--ignore-scripts') || !args.includes('--omit=dev')) process.exit(2);
const root = path.dirname(path.dirname(process.argv[1]));
const { recipe, defect } = JSON.parse(fs.readFileSync(path.join(root, 'package-recipe.json')));
fs.appendFileSync(path.join(root, 'events'), JSON.stringify({ kind: 'npm', version }) + '\\n');
const design = path.join(prefix, 'node_modules', '@helpra', 'design');
function write(base, name, value = '') {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}
write(design, 'package.json', JSON.stringify({ name: '@helpra/design', version, type: 'module', recipe }));
copyStagedRuntime(design);
write(design, 'bin/helpra-design.mjs');
write(design, 'dist/service/daemon-entry.js', ${JSON.stringify(candidate)});
if (defect?.startsWith('bin/') || defect?.startsWith('dist/')) {
  fs.unlinkSync(path.join(design, defect));
}
const tokens = '--shadow-lift: none; --ink: #222; --float-bg: #fff;';
function ui(base, broken) {
  const target = defect === 'bad-export' ? '../tokens.css' : broken === 'nested-missing' ? './missing.css' : './dist/tokens.css';
  const cssExport = broken === 'array-export' ? [target]
    : broken === 'conditional-export' ? { development: target, import: './missing.css' }
    : broken === 'nested-conditional-missing' ? { development: './missing.css', import: target }
    : { import: target, default: './dist/tokens.css' };
  write(base, 'package.json', JSON.stringify({ name: '@helpra/ui', exports: { './tokens.css': cssExport } }));
  if (broken !== 'missing-css') write(base, 'dist/tokens.css', '[data-theme="dark"] {' + tokens + '} [data-theme="light"] {' +
    (broken === 'missing-light-token' ? tokens.replace('--ink: #222;', '') : tokens) + '}');
  if (broken === 'tokens-symlink') {
    fs.renameSync(path.join(base, 'dist/tokens.css'), path.join(base, 'dist/actual.css'));
    fs.symlinkSync('actual.css', path.join(base, 'dist/tokens.css'));
  }
}
ui(path.join(prefix, 'node_modules', '@helpra', 'ui'), defect?.startsWith('nested-') ? undefined : defect);
if (defect?.startsWith('nested-')) ui(path.join(design, 'node_modules', '@helpra', 'ui'), defect);
`;

const preload = `
  import childProcess from 'node:child_process';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import path from 'node:path';
  import { setTimeout as delay } from 'node:timers/promises';
  import { fileURLToPath } from 'node:url';
  import { promisify } from 'node:util';
  const root = path.dirname(fileURLToPath(import.meta.url));
  const trace = (kind, extra = {}) => fs.appendFileSync(path.join(root, 'events'), JSON.stringify({ kind, ...extra }) + '\\n');
  const gate = name => fs.existsSync(path.join(root, name));
  if (gate('noisy-preload')) process.stdout.write('Diagnostics from NODE_OPTIONS preload\\n');
  const basename = name => typeof name === 'string' ? path.basename(name) : '';
  const supervisor = basename(process.argv[1]) === 'application-update-entry.js';
  const installer = basename(process.argv[1]) === 'daemon-entry.js' && process.env.HELPRA_DESIGN_UPDATE_TRIAL !== '1';
  const storageFault = fault => {
    if (supervisor && gate('fail-handoff-' + fault)) {
      trace('handoff-storage-error', { fault });
      throw Object.assign(new Error('Fixture storage failure'), { code: 'EACCES' });
    }
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, ...args) => String(input) === 'https://registry.npmjs.org/%40helpra%2Fdesign/latest'
    ? Promise.resolve(Response.json({ name: '@helpra/design', version: ${JSON.stringify(release)} }))
    : fetch(input, ...args);
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    const source = basename(from), destination = basename(to);
    if (destination.startsWith('.retired-') || source.startsWith('.install-') || destination === 'active-version') {
      trace('rename', { source, destination, anchored: String(from).startsWith('/proc/self/fd/') });
    }
    if (destination.startsWith('.retired-') && gate('fail-rename')) throw Object.assign(new Error('fixture rename'), { code: 'EACCES' });
    if (destination === 'active-version') storageFault('selection');
    return rename(from, to);
  };
  const rm = fs.promises.rm;
  fs.promises.rm = async (file, ...args) => {
    if (/^active-version[.].*[.]pending$/u.test(basename(file))) storageFault('selection-cleanup');
    return rm(file, ...args);
  };
  const unlink = fs.promises.unlink;
  fs.promises.unlink = async file => {
    if (basename(file) === 'installation.json') {
      trace('unlink-receipt');
      if (gate('fail-unlink')) throw Object.assign(new Error('fixture unlink'), { code: 'EACCES' });
    }
    return unlink(file);
  };
  const mounted = file => {
    const fd = /^\\/proc\\/self\\/fd(?:info)?\\/(\\d+)/u.exec(String(file))?.[1];
    return String(file).includes('nested-mount') || Boolean(fd && fs.readlinkSync('/proc/self/fd/' + fd).includes('nested-mount'));
  };
  for (const operation of ['lstat', 'mkdir', 'open', 'readFile', 'readdir', 'realpath']) {
    const original = fs.promises[operation];
    fs.promises[operation] = async (file, ...args) => {
      if (operation === 'open' && basename(file) === 'installation.json' && supervisor && gate('deny-handoff-receipt-read')) {
        trace('handoff-receipt-read-denied');
        throw Object.assign(new Error('Fixture receipt is unreadable'), { code: 'EACCES' });
      }
      if (operation === 'lstat' && basename(file) === 'application-updates') storageFault('directory');
      if (operation === 'open' && basename(file) === 'install.lease') storageFault('lease');
      if (operation === 'realpath' && basename(file) === 'daemon-entry.js') storageFault('candidate');
      if (operation === 'lstat' && basename(file) === 'design.sqlite') storageFault('snapshot');
      if (operation === 'open' && basename(file) === 'application-updates' &&
          (supervisor ? gate('fail-handoff-close') : installer && gate('fail-installer-close'))) {
        const handle = await original(file, ...args);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          if (supervisor) storageFault('close');
          else {
            trace('installer-storage-close-error');
            throw Object.assign(new Error('Fixture storage cleanup failure'), { code: 'EIO' });
          }
        };
        return handle;
      }
      if (String(file).includes('/application-updates') && gate('trace-storage')) trace('storage', { operation });
      if (gate('trace-mount') && mounted(file)) {
        trace('nested-mount-access', { operation });
        if (String(file).startsWith('/proc/self/fdinfo/')) return 'mnt_id: 999999999\\n';
      }
      return original(file, ...args);
    };
  }
  if (gate('simulate-windows')) {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.execve = undefined;
    process.env.SystemRoot = path.join(root, 'windows-profile');
    const execute = childProcess.execFile;
    const execFile = (file, args, options, callback) => {
      if (file.endsWith('powershell.exe') && options.env?.HELPRA_ACL_KIND) {
        const { HELPRA_ACL_KIND: kind, HELPRA_ACL_PATH: name } = options.env;
        trace('acl', { subject: basename(name), directory: kind === 'directory' });
        if (kind === 'directory' && basename(name) !== 'application-updates') return process.nextTick(callback, new Error('Inherited ACL'));
        return process.nextTick(callback, null, '', '');
      }
      return args[0]?.endsWith('npm/bin/npm-cli.js')
        ? execute(file, [path.join(root, 'bin', 'npm'), ...args.slice(1)], options, callback)
        : execute(file, args, options, callback);
    };
    execFile[promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
      execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
    });
    childProcess.execFile = execFile;
  }
  syncBuiltinESMExports();
  if (supervisor && process.env.UPDATE_FIXTURE_HANDOFF_GATE === '1') {
    trace('handoff-wait');
    while (!gate('allow-handoff')) await delay(25);
    trace('handoff-resume');
  }
  if (process.env.HELPRA_DESIGN_UPDATE_TRIAL === '1' && gate('delay-trial-startup')) {
    process.once('exit', () => trace('trial-bootstrap-exit', { pid: process.pid }));
    trace('trial-before-startup-lease', { pid: process.pid });
    while (!gate('allow-trial-startup')) await delay(25);
  }
`;

interface Event {
  kind: string;
  version?: string;
  source?: string;
  destination?: string;
  installId?: string | null;
  pid?: number;
  selected?: string | null;
  anchored?: boolean;
  fault?: string;
}

export function observeUpdateProcess(argv: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  const child = spawn(process.execPath, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostics = '';
  let ready = false;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { if (chunk.includes('"event":"ready"')) ready = true; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { diagnostics += chunk; });
  return { child, get ready() { return ready; }, get diagnostics() { return diagnostics; } };
}

export async function updateFixture(root?: string) {
  const directory = await realpath(root ?? await mkdtemp(path.join(tmpdir(), 'helpra-update-')));
  const state = path.join(directory, 'state');
  const updates = path.join(state, 'application-updates');
  const pointer = path.join(updates, 'active-version');
  const npmPath = path.join(directory, 'bin', 'npm');
  const hook = path.join(directory, 'update-hook.mjs');
  await ensurePrivateDirectory(state);
  await mkdir(path.dirname(npmPath));
  await writeFile(npmPath, npm, { mode: 0o700 });
  await writeFile(hook, preload);
  const [controlPort, previewPort] = await Promise.all([freePort(), freePort()]);
  const origin = `http://127.0.0.1:${controlPort}`;
  const args = [directory, directory, String(controlPort), String(previewPort), 'self_update'];
  const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(hook).href}`.trim(),
    CI: 'true', HELPRA_DESIGN_UPDATE_MODE: 'self_update', DESIGN_EMBED_PARENT_ORIGIN: undefined,
    PATH: [path.dirname(npmPath), path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter) };
  const packageRecipe = (recipe: 'crash' | 'gate' | 'gate-crash' | 'healthy', defect?: string) =>
    writeFile(path.join(directory, 'package-recipe.json'), JSON.stringify({ recipe, defect }));
  const slot = (version = release) => path.join(updates, version);
  const inUseLease = (version = release) => path.join(updates, `.in-use-${version}.lease`);
  const startupLease = path.join(state, '.update-startup.lease');
  const flag = (name: string) => writeFile(path.join(directory, name), '');
  async function events(kind?: Event['kind']): Promise<Event[]> {
    const lines = await readFile(path.join(directory, 'events'), 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
      throw error;
    });
    return lines.split('\n').filter(Boolean).map(line => JSON.parse(line) as Event).filter(event => !kind || event.kind === kind);
  }
  const startDaemon = (mode = 'self_update') => observeUpdateProcess([daemon, ...args.slice(0, -1), mode], env);
  const startCli = (argv: string[]) => observeUpdateProcess([cli, ...argv], env);
  const startInstall = (handoffGate = false) => observeUpdateProcess(['--input-type=module', '--eval', `
    import { installApplicationUpdate } from ${JSON.stringify(installedModule)};
    const [state, release, ...args] = process.argv.slice(1);
    await installApplicationUpdate(state, release, () => ({ launch: { entry: 'daemon', args }, close: async () => {} }));
  `, '--', state, release, ...args], { ...env, UPDATE_FIXTURE_HANDOFF_GATE: handoffGate ? '1' : undefined });
  const status = () => fetch(origin + '/api/update/status', { signal: AbortSignal.timeout(2000) });
  const apply = () => fetch(origin + '/api/update/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: release }), signal: AbortSignal.timeout(5000) });
  async function expectHealth(version: string) {
    await vi.waitFor(async () => {
      const health = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) });
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ version });
    }, { timeout: 12000 });
  }
  async function copyPreviousPackage(prefix: string, version: string) {
    const pkg = path.join(prefix, 'node_modules', '@helpra', 'design');
    await mkdir(pkg, { recursive: true, mode: 0o700 });
    await cp(dist, path.join(pkg, 'dist'), { recursive: true });
    await mkdir(path.join(pkg, 'bin'));
    await cp(cli, path.join(pkg, 'bin', path.basename(cli)));
    await mkdir(path.join(pkg, 'design-system/helpra'), { recursive: true });
    await cp(designTokens, path.join(pkg, 'design-system/helpra/tokens.json'));
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ type: 'module', name: '@helpra/design', version }));
    await symlink(path.resolve(dist, '../node_modules'), path.join(pkg, 'node_modules'), 'junction');
    return pkg;
  }
  async function selectReceiptlessPrevious() {
    await copyPreviousPackage(slot(selectedRelease), selectedRelease);
    await writeFile(pointer, selectedRelease, { mode: 0o600 });
  }
  async function seedTrialPackage() {
    await mkdir(updates, { mode: 0o700, recursive: true });
    await execute(process.execPath, [npmPath, 'install', '--prefix', slot(), '--ignore-scripts', '--omit=dev', `@helpra/design@${release}`], { env });
  }
  const retired = async () => (await readdir(updates)).filter(name => name.startsWith('.retired-'));
  return { root: directory, state, updates, pointer, slot, inUseLease, startupLease, flag, npmPath, origin, args, env, controlPort, previewPort, retired,
    packageRecipe, events, apply, status, expectHealth, startDaemon, startCli, startInstall, selectReceiptlessPrevious, copyPreviousPackage, seedTrialPackage };
}
