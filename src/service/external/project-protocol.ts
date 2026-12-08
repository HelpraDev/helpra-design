import { z } from 'zod';
import { roleFields, savedMembershipSchema } from '../../contracts/external-account.js';
import { externalUserSchema } from '../../contracts/external-auth.js';
import { projectPermissionsSchema, roleIdSchema } from '../../contracts/external-access.js';
import { idSchema, relativePathSchema } from '../../contracts/common.js';
import { recentItemSchema } from '../../contracts/recents.js';
import { uiStateSchema } from '../../contracts/ui-session.js';
import { previewLeaseIdSchema } from '../../contracts/preview-lease.js';
import { previewClockSampleSchema } from './preview-lease-clock.js';
import { externalPasswordRecord } from './passwords.js';

const positive = z.number().int().positive();
const time = z.number().int().nonnegative();
export const storedDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const credentialSchema = z.strictObject({
  userId: z.uuid(), credentialId: storedDigest, credentialKind: z.enum(['browser', 'bearer']),
  authEpoch: positive,
});
export type CredentialRef = z.infer<typeof credentialSchema>;
export const projectTargetSchema = z.strictObject({
  projectKey: z.uuid(), workingCopyId: idSchema, portableProjectId: idSchema,
  managedLocator: relativePathSchema, aclVersion: positive, visibilityVersion: positive, version: positive,
  lifecycle: z.enum(['active', 'archived', 'purged']), roleId: roleIdSchema.nullable(), permissions: projectPermissionsSchema,
  trashId: z.uuid().nullable(), archivedAt: time.nullable(),
});
export type ProjectTarget = z.infer<typeof projectTargetSchema>;
const targetSelector = z.union([z.strictObject({ workingCopyId: idSchema }), z.strictObject({ projectKey: z.uuid() })]);
export type TargetSelector = z.infer<typeof targetSelector>;

export const resourceGrantSchema = credentialSchema.extend({
  digest: storedDigest, projectKey: z.uuid().nullable(), workingCopyId: idSchema.nullable(),
  aclVersion: positive.nullable(), visibilityVersion: positive.nullable(),
  audience: z.enum(['http', 'mcp']),
  systemId: idSchema.nullable(),
  kind: z.enum(['render', 'system', 'capture-preview', 'resource', 'download', 'export-job', 'staged-attachment', 'purge']),
  resourceId: z.string().min(1).max(4096), operation: idSchema, revision: z.string().max(200), expiresAt: time,
});
export type ResourceGrant = z.infer<typeof resourceGrantSchema>;
const issuedGrantSchema = resourceGrantSchema.extend({ previewIssued: previewClockSampleSchema.optional() });
const assetLease = z.strictObject({
  grant: resourceGrantSchema, displayDigest: storedDigest, opened: z.boolean(),
});
const assetLeaseLookup = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('read'), grantDigest: storedDigest, renderId: idSchema }),
  z.strictObject({ kind: z.literal('recover') }),
]);

const membership = { actorId: z.uuid().optional(), projectKey: z.uuid(), userId: z.uuid(), expectedVersion: positive.nullable() };
const roleDefinition = z.strictObject({
  roleId: roleIdSchema, ...roleFields, isSystem: z.boolean(), version: positive, createdAt: time, updatedAt: time,
});
const principal = {
  user: externalUserSchema, epoch: positive, defaultRole: z.strictObject({
    roleId: roleIdSchema, permissions: projectPermissionsSchema,
  }).nullable(),
};
export const accessCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('readBrowserPrincipal'), digest: storedDigest, now: time }),
  z.strictObject({ action: z.literal('readUser'), userId: z.uuid() }),
  z.strictObject({ action: z.literal('readPasswordRecord'), userId: z.uuid(), epoch: positive }),
  z.strictObject({ action: z.literal('listTargets'), userId: z.uuid() }),
  z.strictObject({ action: z.literal('readTarget'), userId: z.uuid(), target: targetSelector }),
  z.strictObject({ action: z.literal('registerCopy'), workingCopyId: idSchema, portableProjectId: idSchema,
    name: z.string().min(1).max(200), managedLocator: relativePathSchema,
    member: z.strictObject({ userId: z.uuid(), roleId: roleIdSchema }).optional() }),
  z.strictObject({ action: z.literal('setLifecycle'), projectKey: z.uuid(), version: positive,
    lifecycle: projectTargetSchema.shape.lifecycle, now: time }),
  z.strictObject({ action: z.literal('listPurgeCleanup') }),
  z.strictObject({ action: z.literal('completePurgeCleanup'), projectKey: z.uuid(), trashId: z.uuid() }),
  z.strictObject({ action: z.literal('renameProject'), projectKey: z.uuid(), version: positive, name: z.string().min(1).max(200) }),
  z.strictObject({ action: z.literal('setMembership'), ...membership, overrideRole: roleIdSchema.nullable() }),
  z.strictObject({ action: z.literal('removeMembership'), ...membership, expectedVersion: positive }),
  z.strictObject({ action: z.literal('saveGrants'), grants: z.array(issuedGrantSchema).max(2048), clock: previewClockSampleSchema }),
  z.strictObject({ action: z.literal('readGrant'), digest: storedDigest, now: time }),
  z.strictObject({ action: z.literal('readPreviewGrant'), digest: storedDigest, clock: previewClockSampleSchema }),
  z.strictObject({ action: z.literal('activePreviewIds'), clock: previewClockSampleSchema }),
  z.strictObject({ action: z.literal('readPreviewAssetLease'), leaseId: previewLeaseIdSchema, clock: previewClockSampleSchema, lookup: assetLeaseLookup }),
  z.strictObject({ action: z.literal('savePreviewAssetLease'), leaseId: previewLeaseIdSchema, clock: previewClockSampleSchema,
    displayDigest: storedDigest, grant: resourceGrantSchema, navigationFailed: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('openPreviewAssetLease'), leaseId: previewLeaseIdSchema, clock: previewClockSampleSchema, grantDigest: storedDigest }),
  z.strictObject({ action: z.literal('releasePreviewAssetLease'), leaseId: previewLeaseIdSchema, credentialId: storedDigest,
    workingCopyId: idSchema, renderId: idSchema, displayDigest: storedDigest.optional(), grantDigest: storedDigest.optional() }),
  z.strictObject({ action: z.literal('consumeGrant'), digest: storedDigest }),
  z.strictObject({ action: z.literal('readUiState'), userId: z.uuid(), tabKey: z.string().max(128), workingCopyId: idSchema.optional() }),
  z.strictObject({ action: z.literal('saveUiState'), userId: z.uuid(), tabKey: z.string().max(128),
    workingCopyId: idSchema, value: uiStateSchema }),
  z.strictObject({ action: z.literal('readRecents'), userId: z.uuid() }),
  z.strictObject({ action: z.literal('touchRecent'), userId: z.uuid(), value: recentItemSchema }),
  z.strictObject({ action: z.literal('listRoles') }),
  z.strictObject({ action: z.literal('saveRole'), roleId: roleIdSchema, ...roleFields, version: positive.nullable(), now: time, actorId: z.uuid().optional() }),
  z.strictObject({ action: z.literal('deleteRole'), roleId: roleIdSchema, version: positive, actorId: z.uuid().optional() }),
  z.strictObject({ action: z.literal('registerSystem'), systemId: idSchema, userId: z.uuid(), reservationOwner: z.uuid().optional() }),
  z.strictObject({ action: z.literal('listSystemLifecycle') }),
  z.strictObject({ action: z.literal('readSystem'), systemId: idSchema }),
  z.strictObject({ action: z.literal('archiveSystem'), systemId: idSchema, archiveId: idSchema, version: positive }),
]);
export type AccessCommand = z.infer<typeof accessCommandSchema>;

export const accessResults = {
  readBrowserPrincipal: z.strictObject({ ...principal, csrfToken: z.string() }).nullable(),
  readUser: z.strictObject(principal).nullable(),
  readPasswordRecord: z.string().regex(externalPasswordRecord).nullable(),
  listTargets: z.array(projectTargetSchema),
  readTarget: projectTargetSchema.nullable(),
  registerCopy: z.boolean(),
  setLifecycle: z.boolean(),
  listPurgeCleanup: z.array(z.strictObject({ projectKey: z.uuid(), trashId: z.uuid(), workingCopyId: idSchema })),
  completePurgeCleanup: z.boolean(),
  renameProject: z.boolean(),
  setMembership: savedMembershipSchema.extend({ version: positive }).nullable(),
  removeMembership: z.union([savedMembershipSchema.extend({ version: z.null() }).nullable(), z.literal('missing_reference')]),
  saveGrants: z.boolean(),
  readGrant: resourceGrantSchema.nullable(),
  readPreviewGrant: z.union([resourceGrantSchema, z.literal('expired'), z.null()]),
  activePreviewIds: z.array(idSchema),
  readPreviewAssetLease: assetLease.nullable(),
  savePreviewAssetLease: z.boolean(),
  openPreviewAssetLease: z.boolean(),
  releasePreviewAssetLease: z.null(),
  consumeGrant: z.boolean(),
  readUiState: z.array(z.strictObject({ workingCopyId: idSchema, value: uiStateSchema })),
  saveUiState: z.null(),
  readRecents: z.array(recentItemSchema),
  touchRecent: z.null(),
  listRoles: z.strictObject({ roles: z.array(roleDefinition.extend({ memberCount: z.number().int().nonnegative() })), adminCount: z.number().int().nonnegative() }),
  saveRole: z.boolean(),
  deleteRole: z.boolean(),
  registerSystem: z.boolean(),
  listSystemLifecycle: z.array(z.tuple([idSchema, idSchema.nullable(), positive])),
  readSystem: z.strictObject({ createdByUserId: z.uuid(), archiveId: idSchema.nullable(), version: positive }).nullable(),
  archiveSystem: z.boolean(),
} satisfies Record<AccessCommand['action'], z.ZodType>;
