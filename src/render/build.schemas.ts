import { z } from 'zod';
import { diagnosticSchema, hashSchema, idSchema, relativePathSchema } from '../contracts/common.js';
import { sourceLocationSchema } from '../contracts/render.js';
import { isForbiddenSourcePath } from '../project/paths.js';

const outputPathSchema = relativePathSchema.refine((file) => !isForbiddenSourcePath(file), 'Private output path');
// Unknown legacy fields (including offlineHtml, editing and root) are deliberately discarded.
export const persistedBuiltOutputSchema = z.object({
 files: z.array(outputPathSchema), entryFile: outputPathSchema,
 renderId: idSchema.optional(), dependencyDigest: hashSchema.optional(),
 sources: z.record(z.string(), sourceLocationSchema.extend({ path: outputPathSchema })),
 tokenPaths: z.record(z.string().startsWith('--'), z.string().min(1)).optional(),
 diagnostics: z.array(diagnosticSchema), archiveWorkspaceNavigation: z.literal(true).optional(),
}).refine((output) => new Set(output.files).size === output.files.length && output.files.includes(output.entryFile), 'Invalid output allowlist');

export type PersistedBuiltOutput = z.output<typeof persistedBuiltOutputSchema>;
