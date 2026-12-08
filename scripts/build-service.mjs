import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, writeSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const scriptPath = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
const cacheBase = path.join(root, 'node_modules', '.cache', 'helpra-design-service-build');
const staging = path.join(cacheBase, 'out');
const tsBuildInfoFile = path.join(cacheBase, 'service.tsbuildinfo');
const compileMarkerFile = path.join(cacheBase, '.compile-in-progress');
const publishMarkerFile = path.join(cacheBase, '.publish-in-progress');
const legacyCachePublishedDirsFile = path.join(cacheBase, '.published-dirs.json');
const DIST_MANIFEST_NAME = '.published-dirs.json';
const distPublishedDirsFile = path.join(dist, 'service', DIST_MANIFEST_NAME);
const EXTERNAL_OWNED_DIRS = new Set(['ui', 'external', 'embed', 'site']);
const ASSETS = [
  ['project/demo-assets', 'project/demo-assets'],
  ['shared/scrollbar-appearance.css', 'shared/scrollbar-appearance.css'],
  ['ui/assets/helpra-mark.svg', 'service/assets/helpra-mark.svg'],
  ['service/external/git/askpass-client.mjs', 'service/external/git/askpass-client.mjs'],
];
const LOCKER_STARTUP_TIMEOUT_MS = 3_000;
const LOCK_WAIT_TIMEOUT_MS = 120_000;

await mkdir(dist, { recursive: true });
await mkdir(cacheBase, { recursive: true });

const PERL_FLOCK_EXEC_SCRIPT = [
  'use Fcntl qw(:DEFAULT :flock);',
  '$^F = 1024;',
  'open(my $st, ">&=", 3) or exit 96;',
  'select((select($st), $| = 1)[0]);',
  'sysopen(my $fh, $ARGV[0], O_CREAT | O_RDWR, 0600) or exit 97;',
  'print $st "READY\\n";',
  'flock($fh, LOCK_EX) or exit 98;',
  'print $st "LOCKED\\n";',
  'exec(@ARGV[1..$#ARGV]) or exit 99;',
].join(' ');

const PYTHON_FLOCK_EXEC_SCRIPT = [
  'import fcntl, os, sys',
  'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)',
  'os.write(3, b"READY\\n")',
  'fcntl.flock(fd, fcntl.LOCK_EX)',
  'os.write(3, b"LOCKED\\n")',
  'os.set_inheritable(fd, True)',
  'os.execv(sys.argv[2], sys.argv[2:])',
].join('\n');

function signalExecStarted() {
  try {
    writeSync(3, 'STARTED\n');
    closeSync(3);
  } catch { /* Direct invocation without status fd. */ }
}

function tryListenLock(endpoint) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    const onError = (error) => {
      server.close();
      if (error?.code === 'EADDRINUSE' || error?.code === 'EACCES') {
        resolve(null);
      } else {
        reject(error);
      }
    };
    server.once('error', onError);
    server.listen({ path: endpoint, exclusive: true }, () => {
      server.off('error', onError);
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        await new Promise((done) => server.close(() => done()));
      };
      resolve(release);
    });
  });
}

async function acquireSocketBuildLock(timeoutMs = LOCK_WAIT_TIMEOUT_MS) {
  const realDist = await realpath(dist);
  const hash = createHash('sha256').update(realDist).digest('hex').slice(0, 32);
  // Linux abstract Unix domain socket / Windows exclusive named pipe: zero disk files,
  // kernel-enforced exclusivity, and automatic release on process exit or SIGKILL.
  const endpoint = process.platform === 'linux'
    ? `\0helpra-design-build-service-${hash}`
    : `\\\\.\\pipe\\helpra-design-build-service-${hash}`;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const release = await tryListenLock(endpoint);
    if (release) return release;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for service build lock');
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

function runExecFlockCandidate(command, args, startupTimeoutMs, lockWaitTimeoutMs) {
  return new Promise((resolve) => {
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit', 'pipe'], detached });
    const statusPipe = child.stdio[3];
    let ready = false;
    let locked = false;
    let started = false;
    let statusBuf = '';
    let settled = false;

    const killTree = (signal) => {
      if (detached && child.pid !== undefined) {
        try { process.kill(-child.pid, signal); } catch { /* Group already exited. */ }
      }
      try { child.kill(signal); } catch { /* Already exited. */ }
    };

    const forwardSignal = (signal) => {
      killTree(signal);
      process.exit(1);
    };
    process.once('SIGTERM', forwardSignal);
    process.once('SIGINT', forwardSignal);

    let waitTimer;
    const clearTimers = () => {
      clearTimeout(startupTimer);
      if (waitTimer) clearTimeout(waitTimer);
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      process.off('SIGTERM', forwardSignal);
      process.off('SIGINT', forwardSignal);
      resolve(value);
    };

    const startupTimer = setTimeout(() => {
      if (ready || settled) return;
      killTree('SIGKILL');
      statusPipe?.destroy();
      finish({ outcome: 'locker_failed', error: { code: 'STARTUP_TIMEOUT' } });
    }, startupTimeoutMs);
    startupTimer.unref?.();

    statusPipe?.on('data', (chunk) => {
      statusBuf += chunk.toString('utf8');
      if (!ready && statusBuf.includes('READY\n')) {
        ready = true;
        clearTimeout(startupTimer);
        if (!locked) {
          waitTimer = setTimeout(() => {
            if (locked || settled) return;
            killTree('SIGKILL');
            statusPipe?.destroy();
            finish({ outcome: 'timeout' });
          }, lockWaitTimeoutMs);
          waitTimer.unref?.();
        }
      }
      if (!locked && statusBuf.includes('LOCKED\n')) {
        locked = true;
        clearTimers();
      }
      if (!started && statusBuf.includes('STARTED\n')) {
        started = true;
        clearTimers();
      }
    });

    child.once('error', (error) => {
      finish({ outcome: 'locker_failed', error });
    });

    // Use 'close' so fd 3 finishes draining status markers before settling.
    child.once('close', (code, signal) => {
      if (started) {
        finish(code === 0 ? { outcome: 'completed' } : { outcome: 'target_failed', code, signal });
      } else {
        finish({ outcome: 'locker_failed', code, signal });
      }
    });
  });
}

async function runBuildUnderPosixFlock() {
  // Never unlink the flock file so all contenders lock the exact same inode in the kernel
  // with no sun_path length limit and automatic release on process exit or SIGKILL.
  // Try perl first (present on macOS without Xcode CLI Tools), then fall back to python3
  // on any pre-READY hang/failure or pre-STARTED exec error (including macOS python3 exit-72 stubs).
  const lockFile = path.join(cacheBase, '.build-service.flock');
  const targetCmd = [process.execPath, ...process.execArgv, scriptPath, '--locked'];
  const candidates = [
    ['perl', ['-e', PERL_FLOCK_EXEC_SCRIPT, lockFile, ...targetCmd]],
    ['python3', ['-c', PYTHON_FLOCK_EXEC_SCRIPT, lockFile, ...targetCmd]],
  ];
  const failures = [];
  for (const [command, args] of candidates) {
    const result = await runExecFlockCandidate(command, args, LOCKER_STARTUP_TIMEOUT_MS, LOCK_WAIT_TIMEOUT_MS);
    if (result.outcome === 'completed') return;
    if (result.outcome === 'timeout') {
      throw new Error('Timed out waiting for service build lock');
    }
    if (result.outcome === 'target_failed') {
      throw new Error(`Service build failed with ${result.signal ? `signal ${result.signal}` : `exit code ${result.code}`}`);
    }
    failures.push(`${command}: ${result.error?.code ?? result.signal ?? `exit ${result.code}`}`);
  }
  throw new Error(`No working POSIX flock locker available (${failures.join(', ')})`);
}

async function validateIncrementalStaging(infoFile, outDir) {
  let raw;
  try {
    raw = await readFile(infoFile, 'utf8');
  } catch {
    return;
  }
  const srcRoot = path.join(root, 'src');
  const infoDir = path.dirname(infoFile);
  const expected = [];
  try {
    const parsed = JSON.parse(raw);
    const fileNames = Array.isArray(parsed?.fileNames)
      ? parsed.fileNames
      : Array.isArray(parsed?.program?.fileNames)
        ? parsed.program.fileNames
        : [];
    for (const entry of fileNames) {
      if (typeof entry !== 'string' || entry.endsWith('.d.ts') || !/\.tsx?$/.test(entry)) continue;
      const abs = path.resolve(infoDir, entry);
      const rel = path.relative(srcRoot, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      expected.push(path.join(outDir, rel.replace(/\.tsx?$/, '.js')));
    }
  } catch {
    await rm(infoFile, { force: true });
    return;
  }
  if (!expected.length) {
    await rm(infoFile, { force: true });
    return;
  }
  const checks = await Promise.all(expected.map((file) => stat(file).then((info) => info.isFile(), () => false)));
  if (checks.some((ok) => !ok)) {
    await rm(infoFile, { force: true });
  }
}

async function pruneDeletedOutputs(dir, rel = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await pruneDeletedOutputs(full, childRel);
      if ((await readdir(full)).length === 0) await rm(full, { recursive: true, force: true });
    } else if (entry.name.endsWith('.js')) {
      const tsSource = path.join(root, 'src', childRel.slice(0, -3) + '.ts');
      const tsxSource = path.join(root, 'src', childRel.slice(0, -3) + '.tsx');
      const jsSource = path.join(root, 'src', childRel);
      const exists = await Promise.all([stat(tsSource), stat(tsxSource), stat(jsSource)].map(p => p.then(() => true, () => false)));
      if (!exists.some(Boolean)) await rm(full, { force: true });
    }
  }
}

async function sameFileContent(source, target, verifyBytes = false) {
  const [srcStat, dstStat] = await Promise.all([stat(source), stat(target).catch(() => null)]);
  if (!dstStat || !dstStat.isFile() || srcStat.size !== dstStat.size) return false;
  if (!verifyBytes && srcStat.mtimeMs === dstStat.mtimeMs) return true;
  const [a, b] = await Promise.all([readFile(source), readFile(target)]);
  return a.equals(b);
}

async function publish(source, target, forceVerifyBytes, preserveNames) {
  await mkdir(target, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await publish(from, to, forceVerifyBytes);
    } else if (!(await sameFileContent(from, to, forceVerifyBytes))) {
      const tmp = `${to}.${randomUUID()}.tmp`;
      await writeFile(tmp, await readFile(from));
      await rename(tmp, to);
    }
  }
  const current = new Set(entries.map(entry => entry.name));
  for (const name of await readdir(target)) {
    if (preserveNames?.has(name)) continue;
    if (!current.has(name)) await rm(path.join(target, name), { recursive: true, force: true });
  }
}

function reportTsDiagnostics(diagnostics) {
  const formatted = ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => root,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => '\n',
  });
  process.stderr.write(formatted);
}

function compileServiceInProcess() {
  const configPath = path.join(root, 'tsconfig.service.json');
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) {
    reportTsDiagnostics([readResult.error]);
    return { ok: false, emitSkipped: true };
  }
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    root,
    {
      outDir: staging,
      incremental: true,
      tsBuildInfoFile,
    },
    configPath,
  );
  if (parsed.errors.length) {
    reportTsDiagnostics(parsed.errors);
    return { ok: false, emitSkipped: true };
  }
  const host = ts.createIncrementalCompilerHost(parsed.options);
  const program = ts.createIncrementalProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    host,
    projectReferences: parsed.projectReferences,
    configFileParsingDiagnostics: parsed.errors,
  });
  const preEmitDiagnostics = [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
  if (parsed.options.noEmitOnError && preEmitDiagnostics.length) {
    reportTsDiagnostics(ts.sortAndDeduplicateDiagnostics(preEmitDiagnostics));
    return { ok: false, emitSkipped: true };
  }
  const emitResult = program.emit();
  const allDiagnostics = ts.sortAndDeduplicateDiagnostics([
    ...preEmitDiagnostics,
    ...emitResult.diagnostics,
  ]);
  if (allDiagnostics.length) {
    reportTsDiagnostics(allDiagnostics);
    return { ok: false, emitSkipped: emitResult.emitSkipped };
  }
  return { ok: true, emitSkipped: emitResult.emitSkipped };
}

async function fileExists(filePath) {
  return stat(filePath).then(() => true, () => false);
}

async function readTrackedDirs(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.dirs) ? parsed.dirs : [];
    return list.filter(
      (name) =>
        typeof name === 'string' &&
        name.length > 0 &&
        name !== '.' &&
        name !== '..' &&
        !name.includes('/') &&
        !name.includes('\\') &&
        !EXTERNAL_OWNED_DIRS.has(name),
    );
  } catch {
    return [];
  }
}

async function writeJsonAtomically(filePath, value) {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value)}\n`);
  await rename(tmp, filePath);
}

async function compileAndPublish() {
  // Capture and persist existing service-owned staging/journal dirs into dist/service/.published-dirs.json
  // BEFORE any crash wipe or prune of staging, so even a double SIGKILL mid-compile cannot lose them.
  const prePruneStagingDirs = await readdir(staging)
    .then((dirs) => dirs.filter((d) => !EXTERNAL_OWNED_DIRS.has(d)))
    .catch(() => []);
  const existingDistDirs = await readTrackedDirs(distPublishedDirsFile);
  const preExistingUnion = [...new Set([
    ...existingDistDirs,
    ...prePruneStagingDirs,
    ...(await readTrackedDirs(publishMarkerFile)),
    ...(await readTrackedDirs(legacyCachePublishedDirsFile)),
  ])].sort();
  if (preExistingUnion.some((dir) => !existingDistDirs.includes(dir))) {
    await mkdir(path.dirname(distPublishedDirsFile), { recursive: true });
    await writeJsonAtomically(distPublishedDirsFile, { dirs: preExistingUnion });
  }

  // If a prior build was killed mid-compile, wipe incremental state and staging before rebuilding.
  if (await fileExists(compileMarkerFile)) {
    await rm(tsBuildInfoFile, { force: true });
    await rm(staging, { recursive: true, force: true });
  } else {
    await validateIncrementalStaging(tsBuildInfoFile, staging);
  }
  await mkdir(staging, { recursive: true });
  await writeFile(compileMarkerFile, `${process.pid}\n`);
  const result = compileServiceInProcess();
  if (!result.ok) {
    if (result.emitSkipped) await rm(compileMarkerFile, { force: true });
    process.exitCode = 1;
    return;
  }
  // Remove only the legacy non-compiler SVG from warm staging without deleting compiler emits like embed/types.js.
  await rm(path.join(staging, 'ui', 'assets', 'helpra-mark.svg'), { force: true });
  await pruneDeletedOutputs(staging);
  for (const retired of ['preview-delete.py', 'preview-delete-windows.py']) {
    await rm(path.join(staging, 'render', retired), { force: true });
  }
  for (const [fromRel, toRel] of ASSETS) {
    const target = path.join(staging, toRel);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(root, 'src', fromRel), target, { recursive: true, force: true });
  }
  await rm(compileMarkerFile, { force: true });

  // Never write into browser/SDK/site-owned dist/ subdirectories (ui, external, embed, site).
  const currentDirs = (await readdir(staging))
    .filter((directory) => !EXTERNAL_OWNED_DIRS.has(directory))
    .sort();
  const currentDirSet = new Set(currentDirs);
  // Union all known service-owned top-level dirs and persist into dist/service/.published-dirs.json
  // BEFORE writing to dist/, so cleanup survives both legacy PID-only journals and rm -rf node_modules/.cache.
  const interruptedPublish = await fileExists(publishMarkerFile);
  const previousDirs = new Set([
    ...(await readTrackedDirs(distPublishedDirsFile)),
    ...prePruneStagingDirs,
    ...(await readTrackedDirs(publishMarkerFile)),
    ...(await readTrackedDirs(legacyCachePublishedDirsFile)),
  ]);
  const trackedDirs = [...new Set([...currentDirs, ...previousDirs])].sort();
  await mkdir(path.dirname(distPublishedDirsFile), { recursive: true });
  await writeJsonAtomically(distPublishedDirsFile, { dirs: trackedDirs });
  await writeJsonAtomically(publishMarkerFile, { pid: process.pid, dirs: trackedDirs });
  for (const directory of currentDirs) {
    const preserve = directory === 'service' ? new Set([DIST_MANIFEST_NAME]) : undefined;
    await publish(path.join(staging, directory), path.join(dist, directory), interruptedPublish, preserve);
  }
  for (const vanished of trackedDirs) {
    if (!currentDirSet.has(vanished) && !EXTERNAL_OWNED_DIRS.has(vanished)) {
      await rm(path.join(dist, vanished), { recursive: true, force: true });
    }
  }
  await writeJsonAtomically(distPublishedDirsFile, { dirs: currentDirs });
  await rm(publishMarkerFile, { force: true });
  await rm(legacyCachePublishedDirsFile, { force: true });
}

const isPosixFlockPlatform = process.platform !== 'linux' && process.platform !== 'win32';
if (process.argv[2] === '--locked') {
  // Single PID holds the inherited flock(LOCK_EX) FD across the entire compile + publish cycle.
  signalExecStarted();
  await compileAndPublish();
} else if (isPosixFlockPlatform) {
  await runBuildUnderPosixFlock();
} else {
  const releaseLock = await acquireSocketBuildLock();
  try {
    await compileAndPublish();
  } finally {
    await releaseLock();
  }
}
