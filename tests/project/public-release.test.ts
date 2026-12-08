import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { expect, it } from 'vitest';
import { privateReleaseMaterial, publicTextFile } from '../fixtures/public-release.js';

function git(args: string[], input?: string): string {
  const output = spawnSync('git', args, { input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (output.status !== 0) throw new Error(output.stderr || String(output.error));
  return output.stdout;
}

function ancestors(file: string): string[] {
  const paths = [file];
  for (let parent = posix.dirname(file); parent !== '.'; parent = posix.dirname(parent)) paths.push(parent);
  return paths;
}

function publicTree() {
  const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
  const paths = new Set(files.flatMap(ancestors));
  const attributes = git(['check-attr', '-z', '--stdin', 'export-ignore'], [...paths].join('\0') + '\0').split('\0');
  const ignored = new Set<string>();
  for (let index = 0; index < attributes.length - 1; index += 3) {
    if (attributes[index + 2] === 'set') ignored.add(attributes[index]!);
  }
  return {
    paths,
    excluded: new Set([...paths].filter(file => ancestors(file).some(path => ignored.has(path)))),
    files,
  };
}

function documentPaths(line: string): string[] {
  const links = [...line.matchAll(/\]\(<?([^\s#)>]+)(?:#[^)>]*)?>?\)/gu)].map(link => link[1]!);
  const definition = /^\s*\[[^\]]+\]:\s+<?([^\s#>]+)/u.exec(line)?.[1];
  const paths = [...line.matchAll(/(?<![\w./:@-])(?:(?:[\w.-]+\/)+[\w.-]+\/?|[\w-]+\.md\b)/gu)].map(match => match[0]);
  return [...new Set([...links, ...paths, ...(definition ? [definition] : [])])];
}

// These checks use worktree contents and Git's export attributes, including
// rules on ancestor directories, so they can run before a release commit.
const checkout = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).stdout?.trim() === 'true';

it.runIf(checkout)('keeps private labels and retired tokens out of files exported by Git', () => {
  const { files, excluded } = publicTree();
  const violations = files.filter(file => !excluded.has(file) && publicTextFile.test(file) &&
    privateReleaseMaterial.test(readFileSync(file, 'utf8')));
  expect(violations).toEqual([]);
});

it.runIf(checkout)('keeps public docs and skills references inside the Git export', () => {
  const { files, paths, excluded } = publicTree();
  const violations: string[] = [];
  for (const file of files) {
    if (excluded.has(file) || !/^(?:docs|skills)\/.*\.md$/u.test(file)) continue;
    for (const [index, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      for (const reference of documentPaths(line)) {
        if (reference.includes('://') || reference.startsWith('mailto:')) continue;
        const targets = [posix.join(posix.dirname(file), reference), posix.normalize(reference)]
          .map(target => target.replace(/\/$/u, ''));
        const present = targets.find(target => paths.has(target));
        if (present && excluded.has(present)) violations.push(`${file}:${index + 1}: ${reference}`);
      }
    }
  }
  expect(violations).toEqual([]);
});
