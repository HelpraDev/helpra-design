import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
import { compoundSelectorSchema } from './find-elements.js';
import type { ApplyChangesResult } from './project.types.js';

export const extractHtmlComponentSchema = z.strictObject({
  workingCopyId: idSchema, expectedRevision: revisionSchema, operationId: idSchema,
  name: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  selector: compoundSelectorSchema,
  css: z.string().min(1).max(64 * 1024).optional().describe('Exact text of an identical inline style block in every consumer.'),
  mode: z.enum(['preview', 'apply']).default('preview'),
}).describe('Extract identical saved legacy HTML selected by a compound selector into a shared component. Preview lists every consumer. Apply rewrites the exact occurrences in one source transaction.');

export interface HtmlComponentPlan {
  workingCopyId: string;
  contentRevision: string;
  componentPath: string;
  stylesheetPath?: string;
  initializesComponentDirs: boolean;
  consumers: { path: string; artboardIds: string[]; occurrences: number }[];
  preview?: { html: string; css?: string; truncated: boolean };
  result?: ApplyChangesResult;
}
