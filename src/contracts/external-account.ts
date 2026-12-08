import { z } from 'zod';
import { idSchema } from './common.js';
import { permissionSchema, projectPermissionsSchema, roleIdSchema } from './external-access.js';
import { externalCsrfSchema, externalUserSchema } from './external-auth.js';

export const externalAccountApi = {
  admin: '/api/external/admin',
  me: '/api/external/me',
  invitations: '/api/external/invitations',
  emailChange: '/api/external/me/email-change',
} as const;

export const accountNameSchema = z.string().trim().min(1).max(128).refine(value => !/\p{Cc}/u.test(value));
export const accountEmailSchema = z.string().trim().min(1).max(512);
export const accountPasswordSchema = z.string().min(1).max(1024);
export const accountVersionSchema = z.number().int().positive();
export const maxDemotionProjects = 100;
export const accountRoleSchema = z.discriminatedUnion('globalRole', [
  z.strictObject({ globalRole: z.literal('Admin'), defaultRole: z.null() }),
  z.strictObject({ globalRole: z.literal('Member'), defaultRole: roleIdSchema }),
]);
export const personRoleInputSchema = z.discriminatedUnion('globalRole', [
  accountRoleSchema.options[0],
  accountRoleSchema.options[1].extend({
    projectKeys: z.array(z.uuid()).max(maxDemotionProjects).refine(keys => new Set(keys).size === keys.length).optional(),
  }),
]);

export const roleFields = {
  name: accountNameSchema.max(120),
  description: z.string().trim().max(180).optional(),
  permissions: projectPermissionsSchema,
};
export const roleMemberCount = z.number().int().nonnegative();
export const externalRoleSchema = z.strictObject({
  roleId: roleIdSchema, ...roleFields, isSystem: z.boolean(), version: accountVersionSchema,
  memberCount: roleMemberCount,
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export const externalRolesSchema = z.object({ roles: z.array(externalRoleSchema), adminCount: roleMemberCount });
export type AccountRole = z.infer<typeof accountRoleSchema>;
export type PersonRoleInput = z.infer<typeof personRoleInputSchema>;
export type ExternalRole = z.infer<typeof externalRoleSchema>;

export const projectPageSize = 25;
const listOffset = z.number().int().nonnegative().max(1_000_000);
export const listPageSchema = z.strictObject({ offset: listOffset });
export const listSearchSchema = listPageSchema.extend({ query: z.string().trim().max(128) });
export function accountPageSchema<T>(item: z.ZodType<T>) {
  return z.strictObject({ items: z.array(item).max(projectPageSize), nextOffset: listOffset.nullable() });
}

export const personSchema = externalUserSchema.extend({
  email: accountEmailSchema, defaultRole: roleIdSchema.nullable(), version: accountVersionSchema,
  projectCount: z.number().int().nonnegative(),
});
export const profileSchema = personSchema.omit({ projectCount: true }).extend({
  createdAt: z.iso.datetime(), mailEnabled: z.boolean(),
});
export const emailVerificationSchema = z.enum(['change', 'recovery']);
export const emailAddressInputSchema = z.strictObject({ email: accountEmailSchema, currentPassword: accountPasswordSchema });
export const passwordChangeInputSchema = z.strictObject({ currentPassword: accountPasswordSchema, password: accountPasswordSchema });
export const challengeSchema = z.strictObject({ challengeId: z.uuid(), version: accountVersionSchema });
export const verifyOldCodeSchema = z.strictObject({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) });
export const oldCodeResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('verified') }),
  z.strictObject({ status: z.literal('incorrect'), version: accountVersionSchema, remaining: z.number().int().min(0).max(4) }),
]);

export const publicSecretInputSchema = z.strictObject({ secret: externalCsrfSchema });
export const retryInvitationInputSchema = publicSecretInputSchema.partial();
export const invitationRotationRequired = 'invitation_rotation_required_conflict';
export const confirmEmailInputSchema = publicSecretInputSchema.extend({ password: accountPasswordSchema.optional() });
export const inviteAcceptInputSchema = publicSecretInputSchema.extend({
  name: accountNameSchema, email: accountEmailSchema.optional(), password: accountPasswordSchema,
});
export const inviteCreateInputSchema = z.discriminatedUnion('globalRole', [
  z.strictObject({ ...accountRoleSchema.options[0].shape, email: accountEmailSchema.nullable() }),
  z.strictObject({ ...accountRoleSchema.options[1].shape, email: accountEmailSchema.nullable() }),
]);
export const inviteDetailsSchema = z.strictObject({ email: accountEmailSchema.nullable(), inviter: accountNameSchema });
export const mailFailureCodeSchema = z.enum([
  'transport_changed', 'expired', 'invalid_payload', 'delivery_failed', 'delivery_retry',
  'smtp_credentials', 'smtp_tls', 'smtp_delivery_rejected', 'smtp_temporary_unavailable',
  'integration_network_unavailable', 'integration_destination_blocked', 'external_account_key_unavailable', 'external_secret_invalid',
]);
export type MailFailureCode = z.infer<typeof mailFailureCodeSchema>;
export const invitationSchema = z.strictObject({
  id: z.uuid(), email: accountEmailSchema.nullable(), globalRole: externalUserSchema.shape.globalRole,
  defaultRole: roleIdSchema.nullable(), version: accountVersionSchema, linkVersion: accountVersionSchema, expiresAt: z.iso.datetime(),
  delivery: z.enum(['link', 'unavailable', 'queued', 'retrying', 'sent', 'failed']),
  deliveryError: mailFailureCodeSchema.optional(),
});
export const invitationPageSchema = accountPageSchema(invitationSchema).extend({
  total: z.number().int().nonnegative(), mailEnabled: z.boolean().optional(),
});
export const invitationIssuedSchema = z.strictObject({ invitation: invitationSchema, url: z.url() });

export const projectAccessRowSchema = z.strictObject({
  projectKey: z.uuid(), workingCopyId: idSchema, name: z.string(),
  memberCount: z.number().int().nonnegative(),
});
export const personProjectSchema = projectAccessRowSchema.omit({ memberCount: true }).extend({ roleId: roleIdSchema.nullable() });
export const projectMemberSchema = personSchema.pick({ id: true, name: true, email: true }).extend({
  joinedRole: roleIdSchema, overrideRole: roleIdSchema.nullable(), version: accountVersionSchema,
});
export const savedMembershipSchema = z.strictObject({ version: z.number().int().positive().nullable(), memberCount: z.number().int().nonnegative() });
export const candidateSchema = personSchema.pick({ id: true, name: true, email: true, defaultRole: true });
export const permissions = permissionSchema.options;

export type Person = z.infer<typeof personSchema>;
export type ProfileDetails = z.infer<typeof profileSchema>;
export type Invitation = z.infer<typeof invitationSchema>;
export type ProjectAccessRow = z.infer<typeof projectAccessRowSchema>;
export type ProjectMember = z.infer<typeof projectMemberSchema>;
