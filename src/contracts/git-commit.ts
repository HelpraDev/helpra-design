import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema } from './common.js';

export const gitCommitInputSchema = z.strictObject({
  workingCopyId: idSchema, expectedRevision: revisionSchema,
  baseRevision: revisionSchema.optional().describe('Saved design revision containing the selected tracked files that have been deleted.'),
  paths: z.array(relativePathSchema).min(1).max(200).refine(paths => new Set(paths).size === paths.length, 'Paths must be distinct'),
  message: z.string().trim().min(1).max(4000).refine(text => !text.includes('\0'), 'Commit message must not contain NUL'),
  dryRun: z.boolean().default(false),
}).describe('Commit explicitly selected design source paths in their existing local Git repository. Dry run reports the planned paths without changing the index or HEAD.');
export interface GitCommitResult {
  contentRevision: string;
  paths: string[];
  dryRun: boolean;
  previousCommit: string | null;
  commit?: string;
}
