import { z } from 'zod';
import { DesignError } from './design-error.js';

export const externalOriginsSchema = z.strictObject({
  controlOrigin: z.string(),
  previewOrigin: z.string(),
  derivedPreview: z.boolean(),
});
export type ExternalOrigins = z.infer<typeof externalOriginsSchema>;

const port = z.number().int().min(1).max(65535);
export const externalTransportSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('proxy'), controlPort: port, previewPort: port, trustProxyClientIp: z.boolean() })
    .refine(config => config.controlPort !== config.previewPort),
  z.strictObject({ mode: z.literal('pem'), certFile: z.string().min(1), keyFile: z.string().min(1) }),
  z.strictObject({ mode: z.literal('acme'), email: z.string().min(1).max(254) }),
]);
export type ExternalTransportConfiguration = z.infer<typeof externalTransportSchema>;
export type ExternalTlsMode = ExternalTransportConfiguration['mode'];

export const externalStartConfigurationSchema = z.strictObject({
  mode: z.literal('external'),
  stateDir: z.string().min(1),
  origins: externalOriginsSchema.optional(),
});
export type ExternalStartConfiguration = z.infer<typeof externalStartConfigurationSchema>;

export const externalInstanceSchema = z.strictObject({
  instanceId: z.uuid(),
  controlOrigin: z.string().nullable(),
  previewOrigin: z.string().nullable(),
  tlsMode: z.enum(['proxy', 'pem', 'acme']).nullable(),
  adminBootstrappedAt: z.number().int().nonnegative().nullable(),
  configVersion: z.number().int().positive(),
});
export type ExternalInstance = z.infer<typeof externalInstanceSchema>;

export const externalFailureMessages = {
  external_setup_incomplete: 'Set --public-origin and --tls-mode, or run helpra-design --external in a terminal to configure HTTPS.',
  external_setup_interrupted: 'External setup was interrupted. Run the same command again to continue.',
  external_transport_conflict: 'External TLS uses two distinct proxy ports or one shared public HTTPS port for direct TLS.',
  external_listener_unavailable: 'Could not open an external listener.',
  external_tls_invalid: 'TLS needs a current certificate for both public names and the matching private key.',
  external_acme_failed: 'ACME issuance failed. Check both public DNS names, HTTP port 80 and access to the certificate authority, then restart.',
  external_admin_required: 'Set --bootstrap-admin-file or run helpra-design admin init --state-dir DIR in a terminal to create the first Admin.',
  external_admin_exists: 'This instance already completed first Admin setup.',
  external_admin_file: 'The bootstrap file must be a private, ordinary JSON file with name, email and password.',
  external_admin_input: 'Enter a valid name and email and a password of at least 12 characters and at most 1024 UTF-8 bytes.',
  external_origin_conflict: 'The supplied origins differ from the saved external instance configuration.',
  external_state_conflict: 'External state must be outside the installation, design workspaces, export storage and Git trees.',
  external_storage_unsafe: 'External state requires private, ordinary directories and files owned by the current user.',
  external_instance_busy: 'Another process owns the external instance.',
  external_store_busy: 'The external database is busy.',
  external_store_unavailable: 'The external database could not be opened or verified.',
  external_recovery_required: 'The initialized external database or its instance record is missing. Restore a verified backup before restarting.',
  external_schema_incompatible: 'The external database schema or migration checksums are incompatible.',
  external_backup_failed: 'The external database backup could not be verified or saved.',
  external_account_key_unavailable: 'The external encryption key is unavailable. Restore the instance key file.',
  external_secret_invalid: 'An external encrypted value failed authentication.',
  external_queue_full: 'The external database request queue is full.',
} as const;

export type ExternalFailureCode = keyof typeof externalFailureMessages;

export function isExternalFailureCode(value: unknown): value is ExternalFailureCode {
  return typeof value === 'string' && Object.hasOwn(externalFailureMessages, value);
}

export function externalError(code: ExternalFailureCode): DesignError {
  return new DesignError(code, externalFailureMessages[code]);
}
