import { z } from 'zod';
import {
  accountNameSchema, accountPageSchema, accountRoleSchema, accountVersionSchema, candidateSchema, challengeSchema,
  emailVerificationSchema, invitationPageSchema, invitationSchema, inviteDetailsSchema, listPageSchema, listSearchSchema,
  mailFailureCodeSchema, oldCodeResultSchema, personProjectSchema, personRoleInputSchema, personSchema, profileSchema, projectAccessRowSchema, projectMemberSchema,
} from '../../contracts/external-account.js';
import { externalCsrfSchema, externalSignedInStateSchema } from '../../contracts/external-auth.js';
import { externalPasswordRecord } from './passwords.js';
import { storedDigest } from './project-protocol.js';

const id = z.uuid();
const version = accountVersionSchema;
const now = z.number().int().nonnegative();
const identity = { userId: id, epoch: version };
const editAccount = { ...identity, version, now };
const email = z.strictObject({ key: z.string().min(1), display: z.string().min(1) });
const passwordRecord = z.string().regex(externalPasswordRecord);
const grantSession = z.strictObject({ digest: storedDigest, csrfToken: externalCsrfSchema, previous: storedDigest.optional() });
const origin = z.url();
const mailVersion = version.nullable();
const invitationFields = { actorId: id, token: externalCsrfSchema, now, origin, mailVersion };
const publicInput = { digest: storedDigest, now };
const adminFields = { actorId: id, userId: id, version, now };
const pagination = listPageSchema.shape;
export const accountCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('listPeople'), ...pagination }),
  z.strictObject({ action: z.literal('personProjects'), userId: id, ...pagination }),
  z.strictObject({ action: z.literal('listAccessProjects'), ...pagination, selectedProject: id.optional() }),
  z.strictObject({ action: z.literal('projectMemberCounts'), userId: id, projectKeys: z.array(id).min(1).max(100) }),
  z.strictObject({ action: z.literal('listProjectMembers'), projectKey: id, ...pagination }),
  z.strictObject({ action: z.literal('findCandidates'), projectKey: id, ...listSearchSchema.shape }),
  z.strictObject({ action: z.literal('changePersonRole'), ...adminFields, role: personRoleInputSchema }),
  z.strictObject({ action: z.literal('disablePerson'), ...adminFields }),
  z.strictObject({ action: z.literal('listInvitations'), ...pagination, now }),
  z.strictObject({ action: z.literal('createInvitation'), ...invitationFields, role: accountRoleSchema, email: email.nullable() }),
  z.strictObject({ action: z.literal('rotateInvitation'), ...invitationFields, id, version }),
  z.strictObject({ action: z.literal('retryInvitation'), ...invitationFields, id, version, token: externalCsrfSchema.optional(), mailVersion: version }),
  z.strictObject({ action: z.literal('revokeInvitation'), actorId: id, id, version, now }),
  z.strictObject({ action: z.literal('inspectInvitation'), ...publicInput }),
  z.strictObject({ action: z.literal('acceptInvitation'), ...publicInput, email, name: accountNameSchema, passwordRecord, session: grantSession }),
  z.strictObject({ action: z.literal('beginReauth'), ...identity, now }),
  z.strictObject({ action: z.literal('recordReauthFailure'), ...identity, now }),
  z.strictObject({ action: z.literal('readProfile'), ...identity, mailEnabled: z.boolean() }),
  z.strictObject({ action: z.literal('changeName'), ...editAccount, name: accountNameSchema }),
  z.strictObject({ action: z.literal('changePassword'), ...editAccount, passwordRecord, session: grantSession }),
  z.strictObject({ action: z.literal('startEmailChange'), ...editAccount, email, transportVersion: version }),
  z.strictObject({ action: z.literal('verifyOldCode'), ...editAccount, id, code: z.string().regex(/^\d{6}$/), origin, transportVersion: version }),
  z.strictObject({ action: z.literal('inspectEmailLink'), ...publicInput }),
  z.strictObject({ action: z.literal('confirmEmailLink'), ...publicInput, passwordRecord: passwordRecord.optional(),
    browserUserId: id.optional(), session: grantSession, transportVersion: mailVersion }),
  z.strictObject({ action: z.literal('startRecovery'), ...adminFields, email, token: externalCsrfSchema }),
  z.strictObject({ action: z.literal('recoverAdminLocally'), oldEmailKey: z.string(), email, passwordRecord, now }),
  z.strictObject({ action: z.literal('pruneAccountSecrets'), now }),
  z.strictObject({ action: z.literal('claimMail'), now, transportVersion: version }),
  z.strictObject({ action: z.literal('checkMailClaim'), id, attempt: version, now, messageId: z.string().max(292).optional() }),
  z.strictObject({ action: z.literal('finishMail'), id, attempt: version, now,
    result: z.enum(['sent', 'retry', 'failed']), failure: mailFailureCodeSchema.optional() }),
]);
export type AccountCommand = z.infer<typeof accountCommandSchema>;
export type AccountAction<Action extends AccountCommand['action']> = Extract<AccountCommand, { action: Action }>;
export type SessionGrant = z.infer<typeof grantSession>;

const mailPurpose = z.enum(['invitation', 'email_code', 'email_link', 'email_changed']);
export type MailPurpose = z.infer<typeof mailPurpose>;
export const mailDeliverySchema = z.strictObject({
  id, purpose: mailPurpose, recipient: z.string(), messageKey: z.string(), messageId: z.string().optional(),
  attempt: version, content: z.string(), expiresAt: now,
});
export type MailDelivery = z.infer<typeof mailDeliverySchema>;
const change = z.enum(['saved', 'conflict', 'last_admin', 'role_unavailable']);
const recovery = z.enum(['saved', 'conflict', 'last_admin', 'email_unavailable']);
const confirmation = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('complete'), session: externalSignedInStateSchema.nullable() }),
  z.strictObject({ status: z.literal('invalid') }),
]);
export const accountResults = {
  listPeople: accountPageSchema(personSchema),
  personProjects: accountPageSchema(personProjectSchema).nullable(),
  listAccessProjects: accountPageSchema(projectAccessRowSchema),
  projectMemberCounts: z.array(projectAccessRowSchema.pick({ projectKey: true, memberCount: true })),
  listProjectMembers: accountPageSchema(projectMemberSchema).nullable(),
  findCandidates: accountPageSchema(candidateSchema).nullable(),
  changePersonRole: change,
  disablePerson: change,
  listInvitations: invitationPageSchema,
  createInvitation: invitationSchema.nullable(),
  rotateInvitation: invitationSchema.nullable(),
  retryInvitation: z.enum(['queued', 'conflict', 'rotation_required']),
  revokeInvitation: z.boolean(),
  inspectInvitation: inviteDetailsSchema.nullable(),
  acceptInvitation: externalSignedInStateSchema.nullable().or(z.literal('email_conflict')),
  beginReauth: z.strictObject({ retryAfter: z.number().int().nonnegative(), record: passwordRecord.nullable() }),
  recordReauthFailure: z.null(),
  readProfile: profileSchema.nullable(),
  changeName: z.boolean(),
  changePassword: externalSignedInStateSchema.nullable(),
  startEmailChange: z.union([challengeSchema, z.literal('conflict'), z.literal('email_unavailable')]),
  verifyOldCode: oldCodeResultSchema.nullable(),
  inspectEmailLink: emailVerificationSchema.nullable(),
  confirmEmailLink: confirmation,
  startRecovery: recovery,
  recoverAdminLocally: recovery,
  pruneAccountSecrets: z.null(),
  claimMail: mailDeliverySchema.nullable(),
  checkMailClaim: z.boolean(),
  finishMail: z.null(),
} satisfies Record<AccountCommand['action'], z.ZodType>;
