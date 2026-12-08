import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema } from './common.js';
import { artboardThemeSchema } from './artboard-appearance.js';
import { projectComponentDirsSchema } from './project-component-dirs.js';

export const projectSlugSchema = z.string().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).pipe(relativePathSchema);

export function projectNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}
export const createProjectInputSchema = z.strictObject({
  operationId: idSchema, name: z.string().trim().min(1).max(120), slug: projectSlugSchema.optional(),
  description: z.string().trim().max(1000).optional(), designSystemId: idSchema.optional(), componentDirs: projectComponentDirsSchema.optional(),
  template: z.enum(['empty', 'starter', 'demo']).default('starter'),
  initialThemes: z.array(artboardThemeSchema).min(1).max(64).optional(), initialCanvasName: z.string().trim().min(1).max(120).optional(),
});
const repository = z.string().min(1).max(4096);
const cloneOptions = { branch: z.string().min(1).max(256).optional(), designSubdir: relativePathSchema.optional() };
export const cloneProjectInputSchema = z.union([
  z.strictObject({ repository, destination: z.string().min(1).max(4096), ...cloneOptions }),
  z.strictObject({ operationId: idSchema.optional(), repository, slug: projectSlugSchema, ...cloneOptions }),
  z.strictObject({ operationId: idSchema.optional(), sourceWorkingCopyId: idSchema, slug: projectSlugSchema }),
]);
export const archiveProjectInputSchema = z.strictObject({ workingCopyId: idSchema, expectedRevision: revisionSchema });
export const restoreArchivedProjectInputSchema = z.strictObject({ trashId: idSchema, newSlug: projectSlugSchema.optional() });
export const purgeProjectInputSchema = z.strictObject({ trashId: idSchema, confirmPurge: z.literal(true) });
