import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { hashBytes, jsonText, readProjectBytes } from '../src/project/paths.js';
import {
  baselinePath, baselineSchema, changedFiles, hashes, installProjection, libraryProjection, loadSharedLibrary, mergeLibraries,
  projectLibrary, readLibraryFiles, screenReferences, staleProjection, type Baseline, type Library, type LibraryFiles,
} from './shared-screen-library-data.mjs';
import { projectFolder, readCandidateSet, readProjectSet, sharedDirectory, type LibraryProject, type ProjectName, type ProjectSet } from './shared-screen-library-projects.mjs';
import { assertNoEditorWrite, candidatePath, copyPortableProject, directoryIdentity, ordinaryDirectory, prepareDirectory, withStage } from './shared-screen-library-snapshots.mjs';
import { applySharedLibrary, assertNoApplyJournal, changedSources, recoverApply, sourceRevision, type ApplyPlan } from './shared-screen-library-apply.mjs';

const usage = [
  'Usage: tsx scripts/share-screen-library.mts init <catalog-set>',
  '       tsx scripts/share-screen-library.mts sync <catalog-set> --apply',
  '       tsx scripts/share-screen-library.mts sync <catalog-set> --to <new-directory>',
  '       tsx scripts/share-screen-library.mts sync <catalog-set> --check [--to <candidate-directory>]',
  '       tsx scripts/share-screen-library.mts recover <catalog-set>',
].join('\n');
const run = promisify(execFile);
const builder = fileURLToPath(new URL('./build-component-screens.mts', import.meta.url));
const app = fileURLToPath(new URL('../', import.meta.url));

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function inProject<T>(project: ProjectName, operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) { throw new Error(`${project}: ${message(error)}`, { cause: error }); }
}

async function openSharedRoot(input: string, set: ProjectSet) {
  const root = path.join(input, sharedDirectory);
  const identity = await directoryIdentity(root);
  if (identity === await directoryIdentity(input) || set.projects.some(project => project.directoryId === identity)) {
    throw new Error('The shared library must be separate from the input and the project roots');
  }
  return {
    root,
    async verify() {
      await set.verify();
      if (await directoryIdentity(root) !== identity) throw new Error('The shared library directory changed during synchronization. Run again.');
    },
  };
}

function assertBaseline(project: ProjectName, expected: Readonly<Record<string, string>> | undefined, actual: LibraryFiles): void {
  if (!expected) throw new Error(`Missing baseline hashes for ${project}`);
  const changed = changedFiles(expected, hashes(actual));
  if (changed.length) throw new Error(`Library conflict for ${changed.map(file => `${project}/${file}`).join(', ')}. Preserve the local edits and reconcile them with shared-library.`);
}

async function init(input: string): Promise<void> {
  const set = await readProjectSet(input);
  const destination = path.join(input, sharedDirectory);
  await prepareDirectory(destination, async stage => {
    const sources = [];
    for (const { project, root } of set.projects) {
      await assertNoEditorWrite(root);
      sources.push(await inProject(project, async () => ({
        project, root, files: await readLibraryFiles(root),
        used: set.layout === 'migration' ? undefined : (await screenReferences(root)).ids,
      })));
    }
    const library = mergeLibraries(sources);
    const baseline = baselineSchema.parse({
      schemaVersion: 1, projects: Object.fromEntries(sources.map(({ project, files }) => [project, hashes(files)])),
    });
    await installProjection(stage, libraryProjection(library));
    await writeFile(path.join(stage, baselinePath), jsonText(baseline), { flag: 'wx' });
    for (const { project, root, used } of sources) {
      await assertNoEditorWrite(root);
      assertBaseline(project, baseline.projects[project], await readLibraryFiles(root));
      if (used && !isDeepStrictEqual(used, (await screenReferences(root)).ids)) throw new Error(`${project}: component references changed during initialization. Run again.`);
    }
    await set.verify();
  });
  console.log(`Initialized ${destination}`);
}

async function build(root: string, project: ProjectName, check: boolean): Promise<void> {
  try {
    await run(process.execPath, ['--import', 'tsx', builder, ...(check ? ['--check'] : []), root], { cwd: app });
  } catch (error) {
    if (error instanceof Error && 'stdout' in error && 'stderr' in error) {
      const stdout = typeof error.stdout === 'string' ? error.stdout.trim() : '';
      const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : '';
      if (stdout.endsWith('stale output(s)') && !stderr) {
        throw new Error(`${project}: generated output is stale. Check for local HTML/CSS edits and reconcile the recipes before synchronization.\n${stdout}`, { cause: error });
      }
      if (stderr) throw new Error(`${project}: ${stderr}`, { cause: error });
    }
    throw new Error(`${project}: ${message(error)}`, { cause: error });
  }
}

async function checkProjects(projects: readonly LibraryProject[], library: Library, retainInstalledArchive: boolean): Promise<void> {
  for (const { project, root } of projects) {
    const stale = await inProject(project, async () => {
      const files = await readLibraryFiles(root);
      const { projection } = await projectLibrary(root, library, retainInstalledArchive ? files : undefined);
      return staleProjection(files, projection);
    });
    if (stale.length) throw new Error(`Stale library projection: ${stale.map(file => `${project}/${file}`).join(', ')}`);
    await build(root, project, true);
  }
}

type SyncMode = { kind: 'apply' } | { kind: 'check'; to?: string } | { kind: 'preview'; to: string };

async function sync(input: string, mode: SyncMode): Promise<void> {
  const set = await readProjectSet(input);
  const to = 'to' in mode ? mode.to : undefined;
  const destination = to === undefined ? undefined : await candidatePath(input, to, set.projects.map(({ root }) => root));
  const shared = await openSharedRoot(input, set);
  const sharedRoot = shared.root;
  await assertNoApplyJournal(sharedRoot);
  const baselineBytes = await readProjectBytes(sharedRoot, baselinePath);
  const baselineHash = hashBytes(baselineBytes);
  const baseline = baselineSchema.parse(JSON.parse(baselineBytes.toString('utf8')));
  if (Object.keys(baseline.projects).length !== set.projects.length) throw new Error('The baseline project set differs from the selected catalogs');
  async function verifySourceProjections(): Promise<void> {
    for (const { project, root } of set.projects) assertBaseline(project, baseline.projects[project], await readLibraryFiles(root));
  }
  await verifySourceProjections();
  const sharedFiles = await readLibraryFiles(sharedRoot);
  const library = loadSharedLibrary(sharedFiles);

  async function assertSharedUnchanged(): Promise<void> {
    await shared.verify();
    if (baselineHash !== hashBytes(await readProjectBytes(sharedRoot, baselinePath))
        || changedFiles(hashes(sharedFiles), hashes(await readLibraryFiles(sharedRoot))).length) {
      throw new Error('The shared library changed during synchronization. Run again.');
    }
  }

  if (mode.kind === 'check') {
    const targets = destination ? await readCandidateSet(await ordinaryDirectory(destination), set) : set.projects;
    const checkingWorkingCatalogs = !destination && set.layout !== 'migration';
    await checkProjects(targets, library, checkingWorkingCatalogs);
    await verifySourceProjections();
    await assertSharedUnchanged();
    const count = set.layout === 'migration' ? 'three' : 'two';
    console.log(`All ${count} library projections and generated outputs are current`);
    return;
  }
  async function prepareProject(stage: string, { project, root }: LibraryProject) {
    const candidate = path.join(stage, projectFolder(set.layout, project));
    const verifySource = await copyPortableProject(root, candidate);
    const files = await inProject(project, () => readLibraryFiles(candidate));
    assertBaseline(project, baseline.projects[project], files);
    await build(candidate, project, true);
    const { projection, outputs } = await inProject(project, () => projectLibrary(candidate, library));
    const before = mode.kind === 'apply' ? await inProject(project, () => sourceRevision(candidate)) : undefined;
    await inProject(project, () => installProjection(candidate, projection, files));
    await build(candidate, project, false);
    return { root, candidate, verifySource, before, paths: [...files.keys(), ...projection.keys(), ...outputs] };
  }

  if (mode.kind === 'apply') {
    await withStage(input, async stage => {
      const plans: ApplyPlan[] = [];
      const updated: Baseline = { ...baseline, projects: { ...baseline.projects } };
      for (const source of set.projects) {
        const { project } = source;
        const { root, candidate, verifySource, before, paths } = await prepareProject(stage, source);
        if (!before) throw new Error(`Missing source revision for ${project}`);
        const after = await inProject(project, () => sourceRevision(candidate));
        plans.push({ project, root, candidate, verifySource, before, after, changes: changedSources(before, after, paths) });
        updated.projects[project] = hashes(await readLibraryFiles(candidate));
      }
      if (plans.some(({ changes }) => changes.length)) {
        await applySharedLibrary(plans, path.join(stage, 'backups'), {
          root: sharedRoot, baselineBefore: baselineHash, baselineContent: jsonText(updated), projectSet: set.identity, verify: assertSharedUnchanged,
        });
      } else {
        for (const plan of plans) await plan.verifySource();
        await assertSharedUnchanged();
      }
      const count = set.layout === 'migration' ? 'three' : 'two';
      console.log(`Applied shared library across ${count} projects (${plans.reduce((total, plan) => total + plan.changes.length, 0)} changed files)`);
    });
    return;
  }

  if (!destination) throw new Error(usage);
  await prepareDirectory(destination, async stage => {
    const prepared = [];
    for (const project of set.projects) prepared.push(await prepareProject(stage, project));
    for (const { root, verifySource } of prepared) {
      await assertNoEditorWrite(root);
      await verifySource();
    }
    await assertSharedUnchanged();
  });
  console.log(`Prepared portable catalogs in ${destination}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { apply: { type: 'boolean' }, check: { type: 'boolean' }, to: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: true,
  });
  if (values.help) { console.log(usage); return; }
  const [mode, root] = positionals;
  if (positionals.length !== 2 || !root) throw new Error(usage);
  const input = await ordinaryDirectory(path.resolve(root));
  if (mode === 'init' && !values.apply && !values.check && values.to === undefined) await init(input);
  else if (mode === 'recover' && !values.apply && !values.check && values.to === undefined) {
    const set = await readProjectSet(input);
    const shared = await openSharedRoot(input, set);
    const recovered = await recoverApply(shared.root, set, shared.verify);
    console.log(recovered ? 'Recovered the interrupted library apply' : 'No library apply to recover');
  }
  else if (mode === 'sync' && !values.apply && values.check) await sync(input, { kind: 'check', to: values.to });
  else if (mode === 'sync' && values.apply && !values.check && values.to === undefined) await sync(input, { kind: 'apply' });
  else if (mode === 'sync' && !values.apply && !values.check && values.to) await sync(input, { kind: 'preview', to: values.to });
  else throw new Error(usage);
}

try {
  await main();
} catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
