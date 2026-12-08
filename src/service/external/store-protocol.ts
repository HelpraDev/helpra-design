import { z } from 'zod';
import { externalCsrfSchema } from '../../contracts/external-auth.js';
import { externalOriginsSchema, externalStartConfigurationSchema, externalTransportSchema } from '../../contracts/external.js';
import { externalPasswordRecord } from './passwords.js';
import { accessCommandSchema } from './project-protocol.js';
import { integrationCommandSchema } from './integrations/protocol.js';
import { accountCommandSchema } from './account-protocol.js';
import { syncCommandSchema } from './git/protocol.js';
import { oauthCommandSchema } from './oauth/protocol.js';
import { bridgeCommandSchema } from './bridge/protocol.js';
import { workflowCommandSchema } from './workflow/protocol.js';

export const storeConfigurationSchema = externalStartConfigurationSchema.or(z.strictObject({
  mode: z.literal('local-git'), workspaceRoot: z.string().min(1),
}));

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const requestId = z.number().int().positive();
export const storeRequestEnvelopeSchema = z.object({ id: requestId });
const time = z.number().int().nonnegative();
const credential = z.strictObject({ id: z.uuid(), epoch: z.number().int().positive() });
const login = z.strictObject({ emailKey: z.string(), networkKey: digest.optional(), now: time });
export const storedCredentialSchema = credential.extend({ passwordRecord: z.string().regex(externalPasswordRecord) });
export const loginAttemptSchema = z.discriminatedUnion('limited', [
  z.strictObject({ limited: z.literal(true), retryAfter: z.number().int().positive() }),
  z.strictObject({ limited: z.literal(false), credential: storedCredentialSchema.nullable() }),
]);

const commands = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('readInstance') }),
  z.strictObject({ type: z.literal('readTransport') }),
  z.strictObject({ type: z.literal('configure'), origins: externalOriginsSchema, transport: externalTransportSchema }),
  z.strictObject({ type: z.literal('bootstrap'), name: z.string().min(1).max(128),
    emailDisplay: z.string().min(1), emailKey: z.string().min(1), passwordRecord: z.string().regex(externalPasswordRecord) }),
  login.extend({ type: z.literal('beginLogin') }),
  login.extend({ type: z.literal('recordLoginFailure') }),
  z.strictObject({ type: z.literal('createSession'), credential, emailKey: z.string(), digest,
    csrfToken: externalCsrfSchema, previous: digest.optional(), now: time }),
  z.strictObject({ type: z.literal('readSession'), digest, now: time }),
  z.strictObject({ type: z.literal('touchSession'), digest, now: time }),
  z.strictObject({ type: z.literal('revokeSession'), digest, now: time }),
  z.strictObject({ type: z.literal('access'), input: accessCommandSchema }),
  z.strictObject({ type: z.literal('account'), input: accountCommandSchema }),
  z.strictObject({ type: z.literal('integration'), input: integrationCommandSchema }),
  z.strictObject({ type: z.literal('oauth'), input: oauthCommandSchema }),
  z.strictObject({ type: z.literal('gitSync'), input: syncCommandSchema }),
  z.strictObject({ type: z.literal('bridge'), input: bridgeCommandSchema }),
  z.strictObject({ type: z.literal('workflow'), input: workflowCommandSchema }),
]);
export type StoreCommand = z.infer<typeof commands>;
export const storeMessageSchema = z.union([
  z.strictObject({ type: z.literal('close') }),
  z.strictObject({ id: requestId, command: commands }),
]);
