import { z } from 'zod';
import { hashSchema, idSchema, jsonValueSchema, relativePathSchema, revisionSchema } from '../../../contracts/common.js';
import { gitSourceSchema, gitBindingInputSchema, gitOidSchema, gitProviderSchema, gitSyncErrorSchema } from '../../../contracts/external-integrations.js';
import { importBaselineSchema } from './import-baseline.js';

const id = z.uuid();
const now = z.number().int().nonnegative();
const version = z.number().int().positive();
const project = { projectKey: id };
const operation = { ...project, opId: idSchema };
const byId = { id };
const attempt = { ...byId, attempt: version };
export const manifestSchema = z.array(z.strictObject({
  path: relativePathSchema,
  kind: z.enum(['plain', 'artboard', 'page']),
  beforeHash: hashSchema.nullable(),
  afterHash: hashSchema,
  snapshotHash: hashSchema,
})).max(20_000);
export type SourceManifest = z.infer<typeof manifestSchema>;

const importReceiptSchema = z.strictObject({
  sequence: version, baseOid: gitOidSchema.nullable(), oid: gitOidSchema, beforeRevision: revisionSchema, resultRevision: revisionSchema,
  files: manifestSchema, empty: z.boolean(),
});
export type ImportReceipt = z.infer<typeof importReceiptSchema>;

const prepare = {
  ...operation, ...byId, workingCopyId: idSchema, actorId: id.nullable(), actorName: z.string().min(1).max(200),
  actorKind: z.enum(['human', 'agent']), channel: z.enum(['http', 'mcp']),
  requestHash: hashSchema, baseRevision: revisionSchema, now, incomingOid: gitOidSchema.optional(), initialSnapshotRevision: revisionSchema.optional(),
};
const intentSchema = z.strictObject({
  ...prepare, incomingOid: gitOidSchema.nullable(), initialSnapshotRevision: revisionSchema.nullable(), state: z.enum(['prepared', 'applied', 'aborted', 'needs_reconciliation']),
  bindingVersion: version.nullable(), resultRevision: revisionSchema.nullable(), manifestHash: hashSchema.nullable(),
  response: jsonValueSchema.nullable(), selectsDesignSystem: z.boolean(),
});
export type SourceIntent = z.infer<typeof intentSchema>;

export const syncBindingSchema = gitBindingInputSchema.extend({
  ...project, version, provider: gitProviderSchema, baseOrigin: z.url(),
  expectedRemoteOid: gitOidSchema, lastCommitOid: gitOidSchema.nullable(), syncedRevision: revisionSchema.nullable(),
  importBaseline: importBaselineSchema.default([]), syncedOwnedDigest: hashSchema.nullable(),
  initialCreate: z.boolean().default(false),
});
export type SyncBinding = z.infer<typeof syncBindingSchema>;

const jobSchema = z.strictObject({
  ...attempt, baseOid: gitOidSchema, commitOid: gitOidSchema.nullable(),
  binding: syncBindingSchema, intent: intentSchema, manifest: manifestSchema,
});
export type GitJob = z.infer<typeof jobSchema>;

export const syncCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('readIntent'), ...operation }),
  z.strictObject({ action: z.literal('prepareIntent'), ...prepare, incomingBaseline: importBaselineSchema.optional(),
    selectsDesignSystem: z.boolean().optional() }),
  z.strictObject({ action: z.literal('sealIntent'), ...byId, manifest: manifestSchema, manifestHash: hashSchema, resultRevision: revisionSchema }),
  z.strictObject({ action: z.literal('finishIntent'), ...byId, manifestHash: hashSchema, resultRevision: revisionSchema,
    response: jsonValueSchema.nullable(), now, ownedDigest: hashSchema.optional() }),
  z.strictObject({ action: z.literal('saveResponse'), ...byId, response: jsonValueSchema }),
  z.strictObject({ action: z.literal('settleIntent'), ...byId, state: z.enum(['aborted', 'needs_reconciliation']) }),
  z.strictObject({ action: z.literal('preparedIntents'), after: z.number().int().nonnegative(), incomingProjectKey: project.projectKey.optional() }),
  z.strictObject({ action: z.literal('readDestination'), ...project }),
  z.strictObject({ action: z.literal('readImportReceiptHistory'), ...project, version, workingCopyId: idSchema,
    oid: gitOidSchema, revision: revisionSchema, path: relativePathSchema, beforeHash: hashSchema, localHash: hashSchema,
    beforeSequence: version.optional() }),
  z.strictObject({ action: z.literal('hasPendingSource'), ...project }),
  z.strictObject({ action: z.literal('recoverJobs') }),
  z.strictObject({ action: z.literal('peekGitJob'), now }),
  z.strictObject({ action: z.literal('claimJob'), now, id: id.optional() }),
  z.strictObject({ action: z.literal('recordCommit'), ...attempt, commitOid: gitOidSchema }),
  z.strictObject({ action: z.literal('finishJob'), ...attempt, importBaseline: importBaselineSchema.optional(), ownedDigest: hashSchema }),
  z.strictObject({ action: z.literal('blockJob'), ...attempt, errorCode: gitSyncErrorSchema }),
  z.strictObject({ action: z.literal('retryJob'), ...project, version, now }),
  z.strictObject({ action: z.literal('blockedJob'), ...project, errorCode: z.enum(['git_baseline_conflict', 'git_non_fast_forward_conflict']) }),
  z.strictObject({ action: z.literal('advanceBlockedJob'), ...attempt, version, oldOid: gitOidSchema, newOid: gitOidSchema, now }),
  z.strictObject({ action: z.literal('advanceInitialProject'), ...project, version, oldOid: gitOidSchema, newOid: gitOidSchema }),
  z.strictObject({ action: z.literal('advanceInitialJob'), ...attempt, version, oldOid: gitOidSchema, newOid: gitOidSchema }),
]);
export type SyncCommand = z.infer<typeof syncCommandSchema>;
export type SyncAction<Action extends SyncCommand['action']> = Extract<SyncCommand, { action: Action }>;

export const syncResults = {
  readIntent: intentSchema.nullable(),
  prepareIntent: intentSchema.nullable(),
  sealIntent: z.boolean(),
  finishIntent: z.boolean(),
  saveResponse: z.boolean(),
  settleIntent: z.boolean(),
  preparedIntents: z.array(z.strictObject({ ...byId, ...project, sequence: version, opId: idSchema })),
  readDestination: z.strictObject({ binding: syncBindingSchema, workingCopyId: idSchema, busy: z.boolean() }).nullable(),
  readImportReceiptHistory: z.strictObject({
    origin: importReceiptSchema,
    successors: z.array(importReceiptSchema),
  }).nullable(),
  hasPendingSource: z.boolean(),
  recoverJobs: z.null(),
  peekGitJob: z.strictObject({ id, source: gitSourceSchema.nullable() }).nullable(),
  claimJob: jobSchema.nullable(),
  recordCommit: z.boolean(),
  finishJob: z.boolean(),
  blockJob: z.boolean(),
  retryJob: z.boolean(),
  blockedJob: jobSchema.nullable(),
  advanceBlockedJob: z.boolean(),
  advanceInitialProject: z.boolean(),
  advanceInitialJob: z.boolean(),
} satisfies Record<SyncCommand['action'], z.ZodType>;
