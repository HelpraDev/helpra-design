import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema } from './common.js';

export const componentDirectoryPathSchema = z.string().trim().transform(value => value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
  .pipe(relativePathSchema).refine(value => value.split('/').every(part =>
    !part.startsWith('.') && !['node_modules', 'exports', 'design-system'].includes(part.toLowerCase()) && !part.includes('%')),
  'Component directories must be inside portable project source');
export const projectComponentDirsSchema = z.array(componentDirectoryPathSchema).max(12)
  .refine(paths => new Set(paths.map(path => path.toLowerCase())).size === paths.length, 'Component directories must be unique');
export const listProjectComponentDirsInputSchema = z.strictObject({ workingCopyId: idSchema, contentRevision: revisionSchema.optional() });
const selectDir = { relativePath: componentDirectoryPathSchema.optional(), dirId: idSchema.optional() };
export const manageProjectComponentDirsInputSchema = z.strictObject({
  workingCopyId: idSchema, expectedRevision: revisionSchema, operationId: idSchema,
  action: z.enum(['add', 'remove', 'set_default_write', 'reorder']),
  ...selectDir,
  paths: projectComponentDirsSchema.optional(),
  dirIds: z.array(idSchema).min(1).max(12).optional(),
});
