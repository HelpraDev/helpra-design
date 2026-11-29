import { z } from 'zod';
import { revisionSchema } from './common.js';
import { guideIdentitySchema, publicationMetadataSchema } from './publication.schemas.js';

const commit = z.string().length(40).regex(/^[a-f0-9]{40}$/);
const digest = revisionSchema.length(71);
// Unlike $, the negative lookahead requires the absolute end, including line terminators.
export const publishOperationIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/);
export const publicationPublishInputSchema = z.strictObject({
 operationId: publishOperationIdSchema,
 repository: z.literal('example-org/design-assets'), branch: z.literal('dev'), sourceCommit: commit,
 expected: z.strictObject({ sourceCommit: commit, storeTreeDigest: digest }),
});
const catalog = (projectId: string) => z.strictObject({ projectId: z.literal(projectId), contentRevision: digest, sourceTreeDigest: digest });
export const publicationPublishReceiptSchema = z.strictObject({
 sourceCommit: commit, observedRevision: commit, storeTreeDigest: digest, guide: guideIdentitySchema.extend({ sha256: digest }),
 catalogs: z.strictObject({
  business: catalog('project-example-business'), works: catalog('project-example-workspace'),
 }),
}).refine(value => value.sourceCommit === value.observedRevision && value.guide.version === `git:${value.sourceCommit}`, 'Receipt must describe one verified generation');
export const publicationPublishErrorSchema = z.enum([
 'expected_conflict', 'ref_conflict', 'candidate_invalid', 'git_failed', 'active_drift', 'stop_failed', 'stop_timeout',
 'start_failed', 'smoke_failed', 'rollback_failed', 'interrupted_update', 'system_pin_drift', 'overlay_collision', 'update_failed',
]);
const job = { operationId: publishOperationIdSchema, sourceCommit: commit, requestFingerprint: digest };
export const publicationPublishJobSchema = z.discriminatedUnion('state', [
 z.strictObject({ ...job, state: z.literal('queued') }), z.strictObject({ ...job, state: z.literal('running') }),
 z.strictObject({ ...job, state: z.literal('succeeded'), receipt: publicationPublishReceiptSchema }),
 z.strictObject({ ...job, state: z.literal('failed'), errorCode: publicationPublishErrorSchema }),
]).refine(value => value.state !== 'succeeded' || value.sourceCommit === value.receipt.sourceCommit, 'Job and receipt commits must match');
export const publicationPublishResultSchema = z.strictObject({
 job: publicationPublishJobSchema, currentPublication: z.array(publicationMetadataSchema).length(2),
});
