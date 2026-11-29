import { devNull } from 'node:os';
import { lstat } from 'node:fs/promises';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { gitCommitInputSchema, GitCommitResult } from '../contracts/git-commit.js';
import type { WorkspaceService } from '../contracts/project.js';
import { git, inspectGit } from './git.js';
import { acquireSourceLock } from './locks.js';
import { isForbiddenSourcePath, isMissing, resolveProjectPath, validateCanonicalDirectory } from './paths.js';
import { readSnapshotManifest } from './revisions.js';
import { recoverTransactions, serializeSourceWrite } from './transactions.js';

export async function commitDesignPaths(workspace: WorkspaceService, input: z.output<typeof gitCommitInputSchema>): Promise<GitCommitResult> {
  const entry = (await workspace.listWorkingCopies()).find(copy => copy.workingCopyId === input.workingCopyId);
  if (!entry) throw new DesignError('project_not_registered', 'Unknown working copy');
  const root = await validateCanonicalDirectory(entry.rootPath, { requireCanonical: true });
  return serializeSourceWrite(root, async () => {
    const unlock = await acquireSourceLock(root);
    try {
      if (!input.dryRun) await recoverTransactions(root);
      const revision = await workspace.revision(input.workingCopyId);
      if (revision.contentRevision !== input.expectedRevision) {
        throw new DesignError('source_conflict', 'Design source changed before committing', { currentRevision: revision.contentRevision });
      }
      const repository = await inspectGit(root);
      if (!repository.gitRoot || repository.designSubdir?.startsWith('..')) throw new DesignError('git_unavailable', 'Project has no containing local Git repository');
      const run = (args: string[]) => git(['--literal-pathspecs', '-C', root, '-c', 'commit.gpgSign=false', '-c', `core.attributesFile=${devNull}`,
        '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'protocol.allow=never', ...args]);
      const newPaths = [];
      const known = new Set(revision.files.map(file => file.path));
      const previous = input.baseRevision ? await readSnapshotManifest(root, input.baseRevision) : undefined;
      const deletions = new Set(previous?.files.map(file => file.path));
      for (const [index, relative] of input.paths.entries()) {
        if (relative.includes('%') || relative.split('/').some(part => part.startsWith('.')) || isForbiddenSourcePath(relative) || relative.startsWith('exports/')) {
          throw new DesignError('forbidden_path', 'Commit paths must be public project source files', { field: `paths[${index}]` });
        }
        const filename = await resolveProjectPath(root, relative);
        const stat = await lstat(filename).catch(error => { if (isMissing(error)) return undefined; throw error; });
        const stage = await run(['ls-files', '--stage', '--', relative]);
        if (stage && !/^100(?:644|755) [\da-f]+ 0\t[^\r\n]+$/.test(stage)) {
          throw new DesignError('git_conflict', 'Commit path is a link, submodule or has unresolved index stages', { path: relative });
        }
        if (stat ? !stat.isFile() || !known.has(relative) : known.has(relative) || !deletions.has(relative)) {
          throw new DesignError('forbidden_path', 'Commit path must belong to the current design revision or be a tracked deletion from the saved baseRevision', { path: relative });
        }
        if (!stat) {
          const tracked = repository.gitCommit && await run(['ls-tree', repository.gitCommit, '--', relative]);
          if (!tracked || !/^100(?:644|755) blob [\da-f]+\t[^\r\n]+$/.test(tracked)) {
            throw new DesignError('forbidden_path', 'Deleted design file must be tracked at Git HEAD', { path: relative });
          }
        } else if (!stage) newPaths.push(relative);
      }
      const paths = input.paths;
      const attributes = await run(['check-attr', '-z', 'filter', '--', ...paths]);
      const fields = attributes.split('\0');
      for (let index = 2; index < fields.length; index += 3) {
        if (fields[index] !== 'unspecified' && fields[index] !== 'unset') throw new DesignError('git_conflict', 'Selected path uses a Git clean filter; commit it from a trusted Git client', { path: fields[index - 2] });
      }
      const result = { paths, dryRun: input.dryRun, contentRevision: revision.contentRevision, previousCommit: repository.gitCommit ?? null };
      if (input.dryRun) return result;
      const latest = await inspectGit(root);
      if (latest.gitCommit !== repository.gitCommit || latest.gitRoot !== repository.gitRoot
        || (await workspace.revision(input.workingCopyId)).contentRevision !== input.expectedRevision) {
        throw new DesignError('source_conflict', 'Project or Git HEAD changed before committing');
      }
      try {
        if (newPaths.length) await run(['add', '--intent-to-add', '--', ...newPaths]);
        await run(['commit', '--quiet', '--only', '--no-gpg-sign', '-m', input.message, '--', ...paths]);
      } catch {
        if (newPaths.length && (await inspectGit(root)).gitCommit === repository.gitCommit) {
          await run(['rm', '--cached', '-q', '--ignore-unmatch', '--', ...newPaths]).catch(() => undefined);
        }
        throw new DesignError('git_conflict', 'Local Git commit failed. Check that the selected paths changed, Git identity is configured and the repository has no ongoing merge.');
      }
      const commit = await run(['rev-parse', '--verify', 'HEAD']);
      if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new DesignError('git_unavailable', 'Git commit identity is unavailable');
      return { ...result, commit };
    } finally { await unlock(); }
  });
}
