import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema } from './common.js';

const project = z.strictObject({ kind: z.literal('project'), workingCopyId: idSchema });
const system = z.strictObject({ kind: z.literal('design_system'), systemId: idSchema });
const assetPath = { assetPath: relativePathSchema };
const projectAsset = project.extend(assetPath), systemAsset = system.extend(assetPath);
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const uploadAssetInputSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [projectAsset, systemAsset, z.strictObject({ kind: z.literal('import_staging') })]),
  operationId: idSchema.optional(), expectedRevision: revisionSchema.optional(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/x-icon', 'font/woff2', 'application/zip']),
  base64: z.string().min(4).max(Math.ceil(MAX_ASSET_BYTES / 3) * 4),
});
export const listAssetsInputSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [project, system]), contentRevision: revisionSchema.optional(),
});
export const deleteAssetInputSchema = z.strictObject({
  target: z.discriminatedUnion('kind', [projectAsset, systemAsset]), expectedRevision: revisionSchema, operationId: idSchema,
});
