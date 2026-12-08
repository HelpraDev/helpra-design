import { z } from 'zod';
import { hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';

export const componentDirectoryPathSchema = z.string().trim().transform(value => value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
  .pipe(relativePathSchema).refine(value => value.split('/').every(part =>
    !part.startsWith('.') && !['node_modules', 'exports', 'design-system'].includes(part.toLowerCase()) && !part.includes('%')),
  'Component directories must be inside portable project source');
export const sharedPackageIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const sharedPackageReferenceSchema = z.strictObject({ kind: z.literal('shared_package'), sourceId: sharedPackageIdSchema });
const componentDirectoryEntrySchema = z.union([componentDirectoryPathSchema, sharedPackageReferenceSchema]);
export type ComponentDirectoryEntry = z.infer<typeof componentDirectoryEntrySchema>;
export const localComponentDirs = (entries?: readonly ComponentDirectoryEntry[]) =>
  entries?.filter((entry): entry is string => typeof entry === 'string') ?? [];
export const projectComponentDirsSchema = z.array(componentDirectoryEntrySchema).max(12)
  .refine(entries => new Set(entries.map(entry => typeof entry === 'string' ? 'local:' + entry.toLowerCase() : 'shared:' + entry.sourceId)).size === entries.length,
    'Component directories must be unique');
export const listProjectComponentDirsInputSchema = z.strictObject({
  workingCopyId: idSchema, contentRevision: revisionSchema.optional(), sourceId: sharedPackageIdSchema.optional(),
  offset: z.number().int().nonnegative().max(10_000).optional(), limit: z.number().int().min(1).max(200).optional(),
  contentHash: hashSchema.optional(), componentId: idSchema.optional(),
}).refine(input => !!input.sourceId || [input.offset, input.limit, input.contentHash, input.componentId].every(value => value === undefined),
  'Select a shared package to page through or open its components')
  .refine(input => !input.offset || !!input.contentHash || !!input.contentRevision, 'Use the same package hash or saved revision on subsequent pages');
const selectDir = { relativePath: componentDirectoryPathSchema.optional(), dirId: idSchema.optional() };
export const manageProjectComponentDirsInputSchema = z.strictObject({
  workingCopyId: idSchema, expectedRevision: revisionSchema, operationId: idSchema,
  action: z.enum(['add', 'remove', 'set_default_write', 'reorder']),
  ...selectDir,
  sourceId: sharedPackageIdSchema.optional(),
  paths: projectComponentDirsSchema.optional(),
  dirIds: z.array(idSchema).min(1).max(12).optional(),
});

const sharedPackageNodeSchema = z.strictObject({
  id: idSchema, name: z.string(), path: relativePathSchema, hash: hashSchema, importSpecifier: z.string(),
  group: z.enum(['primitives', 'workspace', 'patterns', 'tokens']),
});
export const sharedPackageTreeSchema = z.strictObject({
  packageName: z.string().min(1).max(214), version: z.string().min(1).max(100), contentHash: hashSchema,
  components: z.array(sharedPackageNodeSchema), tokens: z.array(sharedPackageNodeSchema),
});
export type SharedPackageTree = z.infer<typeof sharedPackageTreeSchema>;
export type SharedPackageNode = z.infer<typeof sharedPackageNodeSchema>;
export const sharedPackageSourceSchema = z.object({ sourceId: sharedPackageIdSchema, packageName: z.string() });
export const sharedPackageDirectorySchema = z.discriminatedUnion('available', [
  sharedPackageReferenceSchema.extend({ dirId: idSchema, label: z.string(), available: z.literal(false), isDefaultWriteTarget: z.literal(false) }),
  sharedPackageReferenceSchema.extend({
    dirId: idSchema, label: z.string(), available: z.literal(true), isDefaultWriteTarget: z.literal(false),
    ...sharedPackageTreeSchema.shape, componentCount: z.number().int().nonnegative(), nextOffset: z.number().int().positive().optional(),
  }),
]);
export type SharedPackageDirectory = z.infer<typeof sharedPackageDirectorySchema>;
