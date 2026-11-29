import { z } from 'zod';
import { hashSchema, idSchema, revisionSchema } from './common.js';

export const sourceExportRequestIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const sourceExportIdSchema = z.string().regex(/^export-[a-f0-9]{64}$/);
export const legacyExportIdSchema = z.string().regex(/^export-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
export const prepareSourceExportSchema = z.strictObject({ workingCopyId: idSchema, contentRevision: revisionSchema, requestId: sourceExportRequestIdSchema })
 .describe('Prepare one immutable full portable source project, including saved history and review. Reuse the same requestId and payload to read the same job; no arbitrary paths.');
export const getSourceExportSchema = z.strictObject({ workingCopyId: idSchema, exportId: z.union([sourceExportIdSchema, legacyExportIdSchema]) })
 .describe('Read a source export job or register a completed legacy export, and obtain a short-lived HTTPS download ticket when ready.');

const jobIdentity = { requestId: sourceExportRequestIdSchema, exportId: sourceExportIdSchema, workingCopyId: idSchema, contentRevision: revisionSchema };
const sourceJobResultSchema = z.discriminatedUnion('state', [
 z.strictObject({ ...jobIdentity, state: z.literal('preparing') }),
 z.strictObject({ ...jobIdentity, state: z.literal('failed'), errorCode: z.enum(['checkpoint_interrupted', 'snapshot_unavailable', 'export_too_large', 'export_storage_busy', 'export_corrupt', 'service_unavailable']) }),
 z.strictObject({ ...jobIdentity, state: z.literal('ready'), size: z.number().int().nonnegative(), sha256: hashSchema, reviewSnapshotDigest: hashSchema, expiresAt: z.iso.datetime(), download: z.strictObject({ url: z.string().url(), expiresAt: z.iso.datetime() }) }),
]);
const legacyResultSchema = z.strictObject({ kind: z.literal('legacy'), state: z.literal('ready'), exportId: legacyExportIdSchema, workingCopyId: idSchema, contentRevision: revisionSchema, size: z.number().int().nonnegative(), sha256: hashSchema, expiresAt: z.iso.datetime(), download: z.strictObject({ url: z.string().url(), expiresAt: z.iso.datetime() }) });
export const sourceExportResultSchema = z.union([sourceJobResultSchema, legacyResultSchema]);
