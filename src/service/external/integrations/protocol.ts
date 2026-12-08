import { syncCommands, syncResults } from '../git/auto-sync-protocol.js';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { accountVersionSchema } from '../../../contracts/external-account.js';
import { hashSchema, idSchema, relativePathSchema, revisionSchema } from '../../../contracts/common.schemas.js';
import { importBaselineSchema } from '../git/import-baseline.js';
import {
  gitBindingInputSchema, gitBindingViewSchema, gitOidSchema, gitProfileInputSchema, gitProfileSchema, gitProfilesSchema, gitPublicationPending, gitPublicationRecovery,
  gitSourceKindSchema, gitSourceSchema, gitSystemBindingSchema, gitVerificationSchema, repositoryPathSchema, smtpInputSchema, smtpViewSchema,
} from '../../../contracts/external-integrations.js';

export const integrationConflict = () => new DesignError('integration_conflict', 'The integration has changed. Reload and try again.');
export const publicationPending = () => new DesignError(gitPublicationPending.code, gitPublicationPending.message);
export const publicationRecovery = () => new DesignError(gitPublicationRecovery.code, gitPublicationRecovery.message);

const id = z.uuid();
const version = accountVersionSchema;
const now = z.number().int().nonnegative();
const savedProfile = gitProfileInputSchema.extend({
  account: z.string().min(1).max(128), tokenPermission: gitProfileSchema.shape.tokenPermission,
});
const importKey = z.strictObject({ actor: z.union([id, z.literal('local')]), requestId: id });
const importReceipt = importKey.extend({ fingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/u) });
const importedBinding = { importId: id, profileVersion: version, binding: gitSourceSchema, oid: gitOidSchema,
  seeded: z.boolean().optional(), receipt: importReceipt.optional() };
const initialTarget = { kind: gitSourceKindSchema, targetId: idSchema };
const systemUnlinkKey = z.strictObject({ systemId: idSchema, version, registration: revisionSchema.nullable() });
const systemGitUnlink = systemUnlinkKey.extend({ repositoryPath: repositoryPathSchema, baseOrigin: gitProfileInputSchema.shape.baseOrigin });
export type SystemGitUnlink = z.infer<typeof systemGitUnlink>;
export const initialSourceSchema = z.strictObject({
  binding: gitSourceSchema, expectedRemoteOid: gitOidSchema, lastCommitOid: gitOidSchema.nullable(), preparedOid: gitOidSchema.nullable(),
  pushState: z.enum(['single', 'legacy', 'overlapping']).nullable(),
});
export type InitialSource = z.infer<typeof initialSourceSchema>;
export const integrationCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('listGitProfiles') }),
  ...Object.values(syncCommands),
  z.strictObject({ action: z.literal('readGitProfile'), id }),
  z.strictObject({ action: z.literal('gitCredential'), id, version }),
  z.strictObject({ action: z.literal('saveGitProfile'), id: id.optional(), expectedVersion: version.optional(), profile: savedProfile, now }),
  z.strictObject({ action: z.literal('recordGitVerification'), id, version, state: gitVerificationSchema,
    account: savedProfile.shape.account.optional(), tokenPermission: savedProfile.shape.tokenPermission.optional(), now }),
  z.strictObject({ action: z.literal('removeGitProfile'), id, version }),
  z.strictObject({ action: z.literal('readBinding'), projectKey: id }),
  z.strictObject({ action: z.literal('saveBinding'), projectKey: id, version, profileVersion: version,
    binding: gitBindingInputSchema, oid: gitOidSchema }),
  z.strictObject({ action: z.literal('removeBinding'), projectKey: id, version }),
  z.strictObject({ action: z.literal('registerGitProject'), ...importedBinding, workingCopyId: idSchema, portableProjectId: idSchema,
    name: z.string().min(1).max(120), managedLocator: relativePathSchema, revision: revisionSchema,
    importBaseline: importBaselineSchema, ownedDigest: hashSchema.optional(), initializeTopology: z.boolean() }),
  z.strictObject({ action: z.literal('registerGitSystem'), ...importedBinding, systemId: idSchema, name: z.string().min(1).max(200), userId: id.optional(), revision: revisionSchema.optional(),
    uiBinding: syncCommands.setUiBinding.omit({ action: true, systemId: true, expectedVersion: true }).optional(),
    uiCacheOid: gitOidSchema.optional(), uiRequiresGitRepo: z.boolean().optional(), uiDependencyRegistration: revisionSchema.optional() }),
  z.strictObject({ action: z.literal('readGitImportReceipt'), ...importKey.shape }),
  z.strictObject({ action: z.literal('readImportProject'), importId: id }),
  z.strictObject({ action: z.literal('hasImportSystem'), importId: id, systemId: idSchema }),
  z.strictObject({ action: z.literal('finishImportProject'), importId: id }),
  z.strictObject({ action: z.literal('removeLocalGitProject'), workingCopyId: idSchema }),
  z.strictObject({ action: z.literal('listLocalGitProjects') }),
  z.strictObject({ action: z.literal('readLocalGitKey'), workingCopyId: idSchema }),
  z.strictObject({ action: z.literal('detachGitSystem'), systemId: idSchema, archiveId: idSchema.optional() }),
  z.strictObject({ action: z.literal('readSystemGitBinding'), systemId: idSchema }),
  z.strictObject({ action: z.literal('readSystemUiDependency'), systemId: idSchema, registration: revisionSchema }),
  z.strictObject({ action: z.literal('recordSystemUiDependency'), systemId: idSchema, required: z.boolean().nullable(), registration: revisionSchema.optional() }),
  z.strictObject({ action: z.literal('prepareSystemGitUnlink'), systemId: idSchema, expectedVersion: version, registration: revisionSchema }),
  z.strictObject({ action: z.literal('pendingSystemGitUnlinks') }),
  systemUnlinkKey.extend({ action: z.literal('cancelSystemGitUnlink'), required: z.literal(true).optional() }),
  systemUnlinkKey.extend({ action: z.literal('finishSystemGitUnlink') }),
  z.strictObject({ action: z.literal('listPreparedSystemPublications') }),
  z.strictObject({ action: z.literal('readInitialSource'), ...initialTarget }),
  z.strictObject({ action: z.literal('advanceInitialSource'), ...initialTarget, oldOid: gitOidSchema, newOid: gitOidSchema,
    previous: gitOidSchema.nullable(), lastCommitOid: gitOidSchema.nullable() }),
  z.strictObject({ action: z.literal('prepareInitialSource'), ...initialTarget, previous: gitOidSchema.nullable(), oid: gitOidSchema, base: gitOidSchema, revision: revisionSchema.optional() }),
  z.strictObject({ action: z.literal('finishInitialSource'), ...initialTarget, oid: gitOidSchema, base: gitOidSchema }),
  z.strictObject({ action: z.literal('rejectInitialSystemPush'), targetId: idSchema, oid: gitOidSchema, base: gitOidSchema, replay: z.boolean() }),
  z.strictObject({ action: z.literal('markLegacySystemReplay'), targetId: idSchema, oid: gitOidSchema, base: gitOidSchema }),
  z.strictObject({ action: z.literal('readSmtp') }),
  z.strictObject({ action: z.literal('smtpCredential'), version }),
  z.strictObject({ action: z.literal('saveSmtp'), version, settings: smtpInputSchema.nullable(), now }),
  z.strictObject({ action: z.literal('rotateKey') }),
]);
export type IntegrationCommand = z.infer<typeof integrationCommandSchema>;
export type IntegrationAction<Action extends IntegrationCommand['action']> = Extract<IntegrationCommand, { action: Action }>;

const removedProfile = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['saved', 'conflict']) }),
  z.strictObject({ state: z.literal('in_use'), total: z.number().int().positive(),
    projects: z.array(z.strictObject({ projectKey: id, name: z.string() })).max(25),
    systems: z.array(z.strictObject({ systemId: idSchema, name: z.string() })).max(25) }),
]);
const profileSave = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('saved'), profile: gitProfileSchema }),
  z.strictObject({ state: z.enum(['conflict', 'in_use', 'duplicate']) }),
]);
const bindingSave = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('saved'), view: gitBindingViewSchema }),
  z.strictObject({ state: z.enum(['conflict', 'overlap', 'missing', 'busy']) }),
]);

export const integrationResults = {
  ...syncResults,
  listGitProfiles: gitProfilesSchema,
  readGitProfile: gitProfileSchema.nullable(),
  gitCredential: z.string().nullable(),
  saveGitProfile: profileSave,
  recordGitVerification: gitProfileSchema.nullable(),
  removeGitProfile: removedProfile,
  readBinding: gitBindingViewSchema.nullable(),
  saveBinding: bindingSave,
  removeBinding: gitBindingViewSchema.nullable(),
  registerGitProject: z.enum(['saved', 'conflict', 'overlap']),
  registerGitSystem: z.enum(['saved', 'conflict', 'overlap']),
  readGitImportReceipt: z.strictObject({ fingerprint: importReceipt.shape.fingerprint, kind: gitSourceKindSchema, targetId: idSchema }).nullable(),
  readImportProject: z.strictObject({ workingCopyId: idSchema }).nullable(),
  hasImportSystem: z.boolean(),
  finishImportProject: z.boolean(),
  removeLocalGitProject: z.boolean(),
  listLocalGitProjects: z.array(idSchema),
  readLocalGitKey: id.nullable(),
  detachGitSystem: z.boolean(),
  readSystemGitBinding: gitSystemBindingSchema.nullable(),
  readSystemUiDependency: z.boolean().nullable(), recordSystemUiDependency: z.boolean(),
  prepareSystemGitUnlink: systemGitUnlink.nullable(),
  pendingSystemGitUnlinks: z.array(systemGitUnlink),
  cancelSystemGitUnlink: z.boolean(), finishSystemGitUnlink: z.boolean(),
  listPreparedSystemPublications: z.array(idSchema),
  readInitialSource: initialSourceSchema.nullable(),
  advanceInitialSource: z.boolean(),
  prepareInitialSource: z.boolean(),
  finishInitialSource: z.boolean(),
  rejectInitialSystemPush: z.boolean(),
  markLegacySystemReplay: z.boolean(),
  readSmtp: smtpViewSchema,
  smtpCredential: z.string().nullable(),
  saveSmtp: smtpViewSchema.nullable(),
  rotateKey: z.enum(['pending', 'complete']),
} satisfies Record<IntegrationCommand['action'], z.ZodType>;
