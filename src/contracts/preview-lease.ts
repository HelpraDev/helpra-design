import { z } from 'zod';
import { idSchema } from './common.js';

export const previewLeaseHeartbeatMs = 20_000;
export const previewLeaseLifetimeMs = 120_000;
export const previewDocumentLifetimeMs = 180_000;
export const previewSessionHeader = 'X-Helpra-Preview-Session';
export const previewGrantExpired = 'grant_expired';
export const previewLeasePath = '/api/preview-display';
export const previewLeaseIdSchema = z.uuidv4();
export const previewLeaseInputSchema = z.strictObject({
 workingCopyId: idSchema,
 renderId: z.string().regex(/^render-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
 leaseId: previewLeaseIdSchema,
 release: z.boolean(),
 displayKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
 grant: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
 assets: z.literal(true).optional(),
 navigationFailed: z.literal(true).optional(),
}).refine(input => !input.navigationFailed || input.assets && !input.release);
export type PreviewLeaseInput = z.infer<typeof previewLeaseInputSchema>;
