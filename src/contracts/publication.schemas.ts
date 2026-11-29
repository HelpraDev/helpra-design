import { z } from 'zod';
import { idSchema, revisionSchema } from './common.js';
export const guideIdentitySchema = z.strictObject({ version: z.string().regex(/^(?:git:[a-f0-9]{40}|content:[a-f0-9]{64})$/), sha256: revisionSchema });
export const publishedCatalogSchema = z.strictObject({
 catalogId: z.enum(['business', 'works']), projectId: idSchema,
 source: z.strictObject({ kind: z.literal('git'), repository: z.literal('example-org/design-assets'), branch: z.literal('dev'), gitCommit: z.string().regex(/^[a-f0-9]{40}$/) }),
 contentRevision: revisionSchema, sourceTreeDigest: revisionSchema, servedAt: z.iso.datetime(), observedRevision: z.string().regex(/^[a-f0-9]{40}$/).optional(),
});
export const publicationMetadataSchema = publishedCatalogSchema.extend({ checkedAt: z.iso.datetime(), lastAttempt: z.enum(['ok', 'pending', 'error']), freshness: z.enum(['current', 'update_pending', 'stale', 'error']), errorCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(), guide: guideIdentitySchema, storeTreeDigest: revisionSchema });
