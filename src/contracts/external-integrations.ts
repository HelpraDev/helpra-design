import { uiLibrarySubdirSchema } from './system-ui-library.js';
import { z } from 'zod';
import { idSchema, relativePathSchema, revisionSchema } from './common.schemas.js';
import { accountEmailSchema, accountNameSchema, accountVersionSchema, externalAccountApi } from './external-account.js';

const admin = externalAccountApi.admin;
export const externalIntegrationApi = {
  profiles: admin + '/git-profiles',
  publications: admin + '/git-profiles/publications',
  smtp: admin + '/smtp',
  status: (projectKey: string) => `/api/external/projects/${projectKey}/git-sync`,
  binding: (projectKey: string) => `${admin}/projects/${projectKey}/git-binding`,
} as const;
export const gitlabTokenScopeRequired = {
  code: 'gitlab_token_write_scope_required',
  message: 'A binding requires a GitLab token with the write_repository or api scope.',
} as const;
export const gitImportSystemRequired = {
  code: 'git_import_missing_design_system',
  message: 'This project requires an external design system. Import it via New design system → From Git, then select it in this dialog.',
} as const;

export const gitProviderSchema = z.enum(['github', 'gitlab']);
const originSchema = z.string().trim().max(512).regex(/^https:\/\/[^/?#\\@\s\p{Cc}]+\/?$/iu).transform((value, ctx) => {
  const url = URL.parse(value);
  if (!url || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(url.hostname)) {
    ctx.addIssue({ code: 'custom', message: 'Expected an HTTPS origin.' });
    return z.NEVER;
  }
  return url.origin;
});
const gitSecret = z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/u);
export const gitProfileInputSchema = z.strictObject({
  label: accountNameSchema,
  provider: gitProviderSchema,
  baseOrigin: originSchema,
  secret: gitSecret.optional(),
});
export const gitVerificationSchema = z.enum(['verified', 'credentials', 'permission', 'rate_limited', 'network', 'destination']);
export const gitProfileSchema = gitProfileInputSchema.omit({ secret: true }).extend({
  id: z.uuid(), hasSecret: z.boolean(), verification: gitVerificationSchema,
  verifiedAt: z.iso.datetime().nullable(), account: z.string().max(128).nullable(),
  tokenPermission: z.enum(['read', 'write']).nullable(),
  bindingCount: z.number().int().nonnegative(), version: accountVersionSchema,
});
export const gitProfilesSchema = z.array(gitProfileSchema);
export const gitPermissionSchema = z.enum(['write', 'read', 'unknown']);
export const repositoryIdSchema = z.string().regex(/^[1-9]\d{0,19}$/u);
export const repositoryPathSchema = z.string().max(512).regex(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+$/u)
  .refine(value => value.split('/').every(part => part !== '.' && part !== '..'));
export const branchNameSchema = z.string().min(1).max(255).refine(value => {
  if (/\.\.|@\{|[\s\p{Cc}~^:?*\x5b\\]/u.test(value) || value === '@' || value.startsWith('-') || value.endsWith('.')) return false;
  return value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
});
export const absentGitBranch = '0'.repeat(40);
export const gitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
export const gitRepositorySchema = z.strictObject({
  id: repositoryIdSchema, path: repositoryPathSchema, defaultBranch: branchNameSchema.nullable(),
  archived: z.boolean(), permission: gitPermissionSchema,
});
export const gitBranchSchema = z.strictObject({
  name: branchNameSchema, oid: gitOidSchema, protected: z.boolean(), permission: gitPermissionSchema,
});
export const gitPageNumber = z.number().int().min(1).max(10_000);
export const gitPageSize = 30;
function gitPage<T>(item: z.ZodType<T>) {
  return z.strictObject({ items: z.array(item).max(gitPageSize), nextPage: gitPageNumber.nullable() });
}
export const gitRepositoryPageSchema = gitPage(gitRepositorySchema);
export const gitBranchPageSchema = gitPage(gitBranchSchema).extend({ emptyBranch: branchNameSchema.optional() });
export const gitSubdirSchema = z.string().max(512).refine(value => !value ||
  relativePathSchema.safeParse(value).success && !/[%\p{Cc}]/u.test(value) &&
  value.split('/').every(part => part === part.trim() && !['.git', '.system'].includes(part.toLowerCase())));
export const gitBindingInputSchema = z.strictObject({
  profileId: z.uuid(), repositoryId: repositoryIdSchema, repositoryPath: repositoryPathSchema,
  branch: branchNameSchema, subdir: gitSubdirSchema, createBranch: z.literal(true).optional(),
});
export const gitSourceSchema = gitBindingInputSchema.omit({ createBranch: true });
const initializeUiLibrary = { initializeIfEmpty: z.boolean().optional() };
export const uiLibrarySelectionSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({ mode: z.literal('in_same_repo'), subdir: uiLibrarySubdirSchema.optional(), ...initializeUiLibrary }),
  gitSourceSchema.omit({ subdir: true }).extend({
    mode: z.literal('git_ui_package'), subdir: uiLibrarySubdirSchema.optional(), expectedRemoteOid: gitOidSchema.nullable(), ...initializeUiLibrary,
  }),
  z.strictObject({ mode: z.literal('local'), localPath: z.string().trim().max(4096).optional(), ...initializeUiLibrary }),
]);
export type UiLibrarySelection = z.infer<typeof uiLibrarySelectionSchema>;
const seedResolution = { target: z.enum(['ui', 'import']), systemId: idSchema, oid: gitOidSchema };
export const gitSeedResolutionSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...seedResolution, action: z.literal('reconcile') }),
  z.strictObject({ ...seedResolution, action: z.literal('abandon'), expectedHead: gitOidSchema.nullable(),
    leavePublishedSeed: z.literal(true).optional() }),
]);
export const pendingGitPublicationSchema = z.strictObject({
  ...seedResolution, destination: gitSourceSchema,
  expectedOid: gitOidSchema.nullable(), bindingCommitted: z.boolean().optional(), phase: z.enum(['ready', 'prepared', 'push_started', 'abandoning']),
});
export type GitSeedResolution = z.infer<typeof gitSeedResolutionSchema>;

export const gitAutoSyncStatusSchema = z.enum(['idle', 'syncing', 'synced', 'error', 'conflict']);
export type GitAutoSyncStatus = z.infer<typeof gitAutoSyncStatusSchema>;
export const gitAutoSyncViewSchema = z.strictObject({
  status: gitAutoSyncStatusSchema,
  version: z.number().int().positive().optional(),
  outcome: z.enum(['checked', 'busy']).optional(),
  lastCheckedAt: z.number().int().nullable(),
  lastSyncedAt: z.number().int().nullable(),
  lastErrorCode: z.string().nullable(),
});
export const uiLibraryViewSchema = z.strictObject({
  mode: z.enum(['none', 'in_same_repo', 'git_ui_package', 'local', 'shared_package']),
  sourceId: z.string().optional(), packageName: z.string().optional(), distAvailable: z.boolean(),
  required: z.boolean().optional(), available: z.boolean().optional(), version: z.number().int().nonnegative(),
  previewBase: z.url().optional(), systemSource: gitSourceSchema.optional(), syncOutcome: z.enum(['checked', 'busy']).optional(), binding: gitSourceSchema.optional(), syncStatus: gitAutoSyncViewSchema.optional(), managedPath: z.string().optional(), localPath: z.string().optional(),
});

export const gitSourceKindSchema = z.enum(['project', 'system']);
export const gitFolderQuerySchema = gitSourceSchema.omit({ profileId: true, subdir: true }).extend({
  kind: gitSourceKindSchema, subdir: gitSubdirSchema.optional(),
});
export const gitFoldersSchema = z.strictObject({
  items: z.array(z.strictObject({ path: gitSubdirSchema, manifest: z.boolean() })).max(301),
  truncated: z.boolean(),
});
const gitImportFields = { name: z.string().trim().min(1).max(200), source: gitSourceSchema, requestId: z.uuid().optional() };
export const gitImportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project'), ...gitImportFields, name: gitImportFields.name.max(120),
    designSystemId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u).nullish() }),
  z.strictObject({ kind: z.literal('system'), ...gitImportFields, uiLibrary: uiLibrarySelectionSchema.optional() }),
]);
export const gitImportPath = externalIntegrationApi.profiles + '/import';
export const gitInitialSourcesPath = externalIntegrationApi.profiles + '/sources';
export const gitInitialSourceUrl = (kind: GitSourceKind, id: string) =>
  gitInitialSourcesPath + '/' + kind + '/' + encodeURIComponent(id);
export const gitSystemBindingUrl = (id: string) => gitInitialSourceUrl('system', id) + '/binding';
export const gitSystemBindingSchema = z.strictObject({ version: accountVersionSchema, source: gitSourceSchema });
export const gitPublicationPending = {
  code: 'git_publication_pending_conflict',
  message: 'The first Git publication is unconfirmed. Use Pull to check its result before archiving, deleting, or unlinking the design system.',
} as const;
export const gitSystemCreationPending = {
  code: 'git_system_creation_pending_conflict',
  message: 'Resolve the pending design system creation in Git publications before changing its lifecycle.',
} as const;
export const gitPublicationRecovery = {
  code: 'git_publication_recovery_conflict',
  message: 'The original Git commit could not be recovered. Restore the original snapshot and retry with the original commit time and author.',
} as const;
export const gitInitialActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pull') }),
  z.strictObject({ action: z.literal('push'), recovery: z.strictObject({
    committedAt: z.iso.datetime({ offset: true }), author: z.string().trim().min(1).max(200).optional(),
  }).optional() }),
]);
export type GitInitialAction = z.infer<typeof gitInitialActionSchema>;
export const gitInitialStateSchema = z.strictObject({
  sync: z.enum(['saved', 'synced']), expectedRemoteOid: gitOidSchema, lastCommitOid: gitOidSchema.nullable(),
});
export type GitSource = z.infer<typeof gitSourceSchema>;
export type GitSourceKind = z.infer<typeof gitSourceKindSchema>;
export type GitFolders = z.infer<typeof gitFoldersSchema>;
export type GitImport = z.infer<typeof gitImportSchema>;
export const gitSyncErrorSchema = z.enum([
  'git_non_fast_forward_conflict', 'git_baseline_conflict', 'git_binding_conflict', 'git_source_reconciliation',
  'git_source_unavailable', 'git_source_paths', 'git_import_budget', 'git_branch_protected', 'git_read_only', 'git_credentials',
  'git_target_not_found', 'git_unverified', 'git_rate_limited', 'git_permission', 'integration_destination_blocked',
  'external_account_key_unavailable', 'external_secret_invalid',
  'integration_network_unavailable', 'git_unavailable', 'git_push_rejected',
]);
export type GitSyncError = z.infer<typeof gitSyncErrorSchema>;
export const gitSyncStatusSchema = z.object({
  sync: z.enum(['waiting', 'saved', 'syncing', 'synced', 'blocked']),
  pending: z.number().int().nonnegative(), lastCommitOid: gitOidSchema.nullable(), errorCode: gitSyncErrorSchema.nullable(),
});
export const gitBindingSchema = gitBindingInputSchema.extend({
  ...gitSyncStatusSchema.shape, profileLabel: accountNameSchema, expectedRemoteOid: gitOidSchema, initialCreate: z.literal(true).optional(),
});
export type GitSyncStatus = z.infer<typeof gitSyncStatusSchema>;
export const gitIncomingInputSchema = z.strictObject({ expectedRevision: revisionSchema });

export const gitBindingViewSchema = z.strictObject({
  version: accountVersionSchema, binding: gitBindingSchema.nullable(),
});

const smtpHostname = z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);
const smtpFields = {
  host: smtpHostname, port: z.number().int().min(1).max(65535),
  tlsPolicy: z.enum(['starttls', 'implicit']),
  login: z.string().trim().max(512).refine(value => !/\p{Cc}/u.test(value)),
  from: z.string().trim().min(1).max(512).refine(value => !/\p{Cc}/u.test(value)),
};
export const smtpInputSchema = z.strictObject({
  ...smtpFields, secret: z.string().min(1).max(1024).refine(value => !/\p{Cc}/u.test(value)).optional(),
});
export const smtpViewSchema = z.strictObject({
  enabled: z.boolean(), settings: z.strictObject(smtpFields).nullable(), hasSecret: z.boolean(),
  verification: z.enum(['unverified', 'verified']), version: accountVersionSchema,
});
export const smtpSaveSchema = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({ enabled: z.literal(true), settings: smtpInputSchema }),
]);
export const smtpTestSchema = z.strictObject({ recipient: accountEmailSchema, settings: smtpInputSchema.optional() });

export type GitProvider = z.infer<typeof gitProviderSchema>;
export type GitProfileInput = z.infer<typeof gitProfileInputSchema>;
export type GitProfile = z.infer<typeof gitProfileSchema>;
export type GitVerification = z.infer<typeof gitVerificationSchema>;
export type GitRepository = z.infer<typeof gitRepositorySchema>;
export type GitBranch = z.infer<typeof gitBranchSchema>;
export type GitRepositoryPage = z.infer<typeof gitRepositoryPageSchema>;
export type GitBranchPage = z.infer<typeof gitBranchPageSchema>;
export type GitBindingInput = z.infer<typeof gitBindingInputSchema>;
export type GitBindingView = z.infer<typeof gitBindingViewSchema>;
export type SmtpInput = z.infer<typeof smtpInputSchema>;
export type SmtpView = z.infer<typeof smtpViewSchema>;
