import { z } from 'zod';
import { idSchema } from '../../../contracts/common.schemas.js';
import { dsLifecycleSchemas } from '../../../contracts/design-system-lifecycle.js';
import { gitOidSchema, gitSourceSchema, type GitSeedResolution, type UiLibrarySelection } from '../../../contracts/external-integrations.js';
import { systemUiLibraryRefSchema } from '../../../contracts/system-ui-library.js';
import { systemSeedLocationSchema, systemSeedStageSchema } from '../system-create-staging.js';
import { uiBindingSchema } from './auto-sync-protocol.js';
import { seedProfileSchema } from './seed-reservation-schema.js';

export const createSchema = dsLifecycleSchemas.design_create_design_system.extend({ slug: idSchema });
export type Create = z.infer<typeof createSchema>;
// The create schema includes up to 64 escaped theme labels and a local path.
export const receiptLimit = 256 * 1024;
export type Abandon = Extract<GitSeedResolution, { action: 'abandon' }>;
export type Selection = Extract<UiLibrarySelection, { mode: 'git_ui_package' }>;

export const recordSchema = z.strictObject({
  systemId: idSchema, version: z.number().int().nonnegative(), source: gitSourceSchema,
  oid: gitOidSchema, expectedOid: gitOidSchema.nullable(), reference: systemUiLibraryRefSchema,
  binding: uiBindingSchema.omit({ systemId: true, version: true, previousOid: true }).optional(),
  phase: z.enum(['staging', 'ready', 'prepared', 'push_started', 'abandoning']).optional(),
  abandonment: z.strictObject({ expectedHead: gitOidSchema.nullable(), leavePublishedSeed: z.literal(true).optional() }).optional(),
  profile: seedProfileSchema.optional(),
  targetRoot: z.string().optional(), targetIdentity: z.string().optional(),
  profileVersion: z.number().int().positive().optional(),
  actorId: z.uuid().optional(),
  completed: z.literal(true).optional(),
  completedRoot: z.strictObject({ root: z.string(), identity: z.string(), registrationOwner: z.uuid().optional() }).optional(),
  creation: z.strictObject({ input: createSchema, owner: z.uuid(), location: systemSeedLocationSchema.optional(),
    staged: systemSeedStageSchema.optional(), fingerprint: z.string().optional(), requestId: z.uuid().optional() }).optional(),
});
export type UiSeedRecord = z.infer<typeof recordSchema>;
