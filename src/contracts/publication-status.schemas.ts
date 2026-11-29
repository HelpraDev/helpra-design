import { z } from 'zod';
import { publicationMetadataSchema } from './publication.schemas.js';
import { publicationPublishJobSchema, publishOperationIdSchema } from './publication-publish.schemas.js';

export const publicationStatusInputSchema = z.strictObject({ operationId: publishOperationIdSchema })
 .describe('Read the durable state of an existing publication by operationId. This does not enqueue or activate a publication.');

export const publicationStatusResultSchema = z.strictObject({
 job: publicationPublishJobSchema,
 observedAt: z.iso.datetime(),
 source: z.enum(['reservation', 'record']),
 rollback: z.literal('unknown'),
 currentPublication: z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('unknown') }),
  z.strictObject({ state: z.literal('known'), observedAt: z.iso.datetime(), catalogs: z.array(publicationMetadataSchema).length(2) }),
 ]),
});
