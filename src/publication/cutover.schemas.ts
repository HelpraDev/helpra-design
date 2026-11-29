import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema } from '../contracts/common.js';
import { graphCoverageSchema } from '../contracts/graph.schemas.js';
import { guideIdentitySchema } from '../contracts/publication.schemas.js';
import { gitCommitSchema } from './schemas.js';

export const cutoverBindingSchema = z.strictObject({
 candidateId: z.string().length(64).regex(/^[a-f0-9]{64}$/),
 validatorImage: z.string().length(71).regex(/^sha256:[a-f0-9]{64}$/),
});
const count = z.number().int().nonnegative();
const portableCatalogSchema = z.strictObject({
 schemaVersion: z.literal(1), projectId: idSchema, gitCommit: gitCommitSchema,
 contentRevision: revisionSchema, sourceTreeDigest: revisionSchema,
 topology: z.strictObject({ canvases: count, pages: count, artboards: count }),
 system: z.strictObject({ gitCommit: gitCommitSchema, treeDigest: revisionSchema }),
 graph: graphCoverageSchema.omit({ missingDescriptionIds: true, runtimeVerified: true }),
});
/** Host-private preparation output. Never an operation input or project descriptor. */
export const cutoverProofSchema = z.strictObject({
 schemaVersion: z.literal(1), validator: z.literal('portable-source-v1'), binding: cutoverBindingSchema,
 candidateRoot: z.string().min(1), gitCommit: gitCommitSchema, sourceTreeDigest: revisionSchema,
 members: z.array(z.strictObject({ path: relativePathSchema, hash: revisionSchema, size: count })).min(1).max(60_000),
 catalogs: z.strictObject({ business: portableCatalogSchema, works: portableCatalogSchema }), guide: guideIdentitySchema,
});
