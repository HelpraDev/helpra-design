import path from 'node:path';
import { mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { DesignError } from '../../../contracts/design-error.js';
import { uiLibraryErrors } from '../../../contracts/system-ui-library.js';
import { entryStat, jsonText, resolveProjectPath } from '../../../project/paths.js';
import { writeGitCommit } from './commit-object.js';
import { assertVacantGitFiles } from './initial-tree.js';
import { remotePath, type GitTreeEntry, type RemoteRef } from './remote-ref.js';

export function uiPackageSeed(packageName: string) {
  return new Map([
    ['package.json', jsonText({ name: packageName, version: '0.1.0', type: 'module',
      exports: { '.': './src/index.ts', './tokens.css': './src/tokens.css' } })],
    ['src/index.ts', 'export { Button } from "./primitives/Button.js";\n'],
    ['src/tokens.css', ':root { --ui-accent: #a56b4f; }\n'],
    ['src/primitives/Button.tsx', 'import type { ComponentProps } from "react";\n\nexport function Button(props: ComponentProps<"button">) {\n  return <button type="button" {...props} />;\n}\n'],
    ['README.md', '# ' + packageName + '\n\nThe source entrypoint is `src/index.ts`. Publish static preview assets in `dist/`.\n'],
  ]);
}

export async function initializeLocalUi(root: string, packageName: string, initialize: boolean) {
  if (!await entryStat(root)) {
    if (!initialize) return { root, initialized: false };
    await mkdir(root, { recursive: true, mode: 0o700 });
  }
  const canonical = await realpath(root);
  if (!(await stat(canonical)).isDirectory()) throw new DesignError('invalid_input', 'Expected a local UI library directory.');
  if (!initialize || (await readdir(canonical)).some(name => name !== '.DS_Store')) return { root: canonical, initialized: false };
  try {
    for (const [file, content] of uiPackageSeed(packageName)) {
      const destination = await resolveProjectPath(canonical, file, { createParents: true });
      await writeFile(destination, content, { flag: 'wx', mode: 0o600 });
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new DesignError('source_conflict', 'The local UI library changed during initialization.');
    }
    throw error;
  }
  return { root: canonical, initialized: true };
}

export async function createUiSeedCommit(remote: RemoteRef, parent: string | null, entries: ReadonlyMap<string, GitTreeEntry>,
  subdir: string, packageName: string, author: string, systemFiles: ReadonlyMap<string, Buffer> = new Map()): Promise<string> {
  const files = new Map<string, Uint8Array | string>(systemFiles);
  for (const [file, content] of uiPackageSeed(packageName)) files.set(remotePath(subdir, file), content);
  assertVacantGitFiles(entries, [...files.keys()]);
  const index = [];
  for (const [file, content] of files) {
    const oid = await remote.git.text(['hash-object', '-w', '--stdin', '--no-filters'], { input: content });
    index.push({ file, oid, mode: '100644' });
  }
  return writeGitCommit(remote, parent, index, author, Date.now());
}

export async function assertManagedUiRoot(root: string) {
  let directory = root;
  let current = await entryStat(directory);
  while (!current && path.dirname(directory) !== directory) {
    directory = path.dirname(directory);
    current = await entryStat(directory);
  }
  if (!current?.isDirectory() || await realpath(directory) !== directory) {
    throw new DesignError(uiLibraryErrors.symlinkEscape, 'The managed UI library must use its registered directory.');
  }
}
