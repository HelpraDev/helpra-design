import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const viteBin = path.join(path.dirname(fileURLToPath(import.meta.resolve('vite/package.json'))), 'bin', 'vite.js');
const tscBin = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
const embedCacheDir = path.join(root, 'node_modules', '.cache', 'helpra-design-embed-build');
const embedBuildInfo = path.join(embedCacheDir, 'embed.tsbuildinfo');
await mkdir(embedCacheDir, { recursive: true });

async function validateEmbedIncrementalOutputs() {
  let raw;
  try {
    raw = await readFile(embedBuildInfo, 'utf8');
  } catch {
    return;
  }
  const embedSrcRoot = path.join(root, 'src', 'embed');
  const embedOutRoot = path.join(root, 'dist', 'embed');
  const infoDir = path.dirname(embedBuildInfo);
  const expected = [];
  try {
    const parsed = JSON.parse(raw);
    const fileNames = Array.isArray(parsed?.fileNames)
      ? parsed.fileNames
      : Array.isArray(parsed?.program?.fileNames)
        ? parsed.program.fileNames
        : [];
    for (const entry of fileNames) {
      if (typeof entry !== 'string' || entry.endsWith('.d.ts') || !/\.ts$/.test(entry)) continue;
      const abs = path.resolve(infoDir, entry);
      const rel = path.relative(embedSrcRoot, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const stem = rel.slice(0, -3);
      expected.push(path.join(embedOutRoot, `${stem}.js`), path.join(embedOutRoot, `${stem}.d.ts`));
    }
  } catch {
    await rm(embedBuildInfo, { force: true });
    return;
  }
  if (!expected.length) {
    await rm(embedBuildInfo, { force: true });
    return;
  }
  const checks = await Promise.all(expected.map((file) => stat(file).then((info) => info.isFile(), () => false)));
  if (checks.some((ok) => !ok)) {
    await rm(embedBuildInfo, { force: true });
  }
}

await validateEmbedIncrementalOutputs();

function runStep(label, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (out.length) process.stdout.write(Buffer.concat(out));
      if (err.length) process.stderr.write(Buffer.concat(err));
      if (code === 0) resolve();
      else reject(new Error(`${label} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`));
    });
  });
}

// Outputs are independent. Limit concurrent compilers to reduce peak memory usage.
await Promise.all([
  runStep('vite:ui', [viteBin, 'build', '--config', 'vite.ui.config.ts']),
  runStep('vite:external', [viteBin, 'build', '--config', 'vite.ui.config.ts', '--mode', 'external']),
]);
await Promise.all([
  runStep('tsc:embed', [tscBin, '-p', 'tsconfig.embed.json', '--incremental', '--tsBuildInfoFile', embedBuildInfo]),
  runStep('service', [path.join(root, 'scripts', 'build-service.mjs')]),
]);
