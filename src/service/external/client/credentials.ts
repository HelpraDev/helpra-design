import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { accessTokenSchema, patSecretSchema, refreshTokenSchema, resourceSchema } from '../../../contracts/external-credentials.js';
import { tryAcquireFileLease } from '../../../project/file-lease.js';
import { ensurePrivateFile, inspectPrivateFile, prepareExternalState, readPrivateFile, syncDirectory,
  writePrivateFile } from '../private-storage.js';
import { credentialVaultUnavailable, openCredentialVault } from './credential-vault.js';

const accessEntry = z.strictObject({ token: accessTokenSchema, expiresAt: z.number().int().nonnegative() });
const cliCredentialSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('oauth'), issuer: z.url(), refreshToken: refreshTokenSchema,
    access: z.partialRecord(resourceSchema, accessEntry) }),
  z.strictObject({ kind: z.literal('pat'), issuer: z.url(), token: patSecretSchema }),
  z.strictObject({ kind: z.literal('reauth'), issuer: z.url() }),
]);
type CliCredential = z.infer<typeof cliCredentialSchema>;
export type CliOAuthCredential = Extract<CliCredential, { kind: 'oauth' }>;
const vaultReferenceSchema = z.strictObject({ kind: z.literal('vault'), issuer: z.url() });
const credentialsOnDisk = z.union([cliCredentialSchema, vaultReferenceSchema]);

export const missingCredential = () => new DesignError('unauthorized', 'Sign in to this server again with helpra-design login <URL>.');

interface LockedCredentials {
  read(): Promise<CliCredential | undefined>;
  save(credential: CliCredential): Promise<void>;
  remove(): Promise<void>;
}

function decodeCredential<T extends { issuer: string }>(value: string, issuer: string, schema: z.ZodType<T>): T {
  try {
    const credential = schema.parse(JSON.parse(value));
    if (credential.issuer === issuer) return credential;
  } catch { /* Never print the contents of the credential. */ }
  throw new DesignError('invalid_input', 'The saved Helpra Design login is unreadable.');
}

export async function withCredentials<T>(issuer: string, run: (store: LockedCredentials) => Promise<T>): Promise<T> {
  const directory = await prepareExternalState(process.env.HELPRA_DESIGN_CREDENTIALS_DIR ?? path.join(os.homedir(), '.helpra', 'design-login'));
  const name = createHash('sha256').update(issuer).digest('hex');
  const filename = path.join(directory, name + '.json');
  const lock = path.join(directory, name + '.lease');
  await ensurePrivateFile(lock);
  const deadline = Date.now() + 20_000;
  let release: (() => void) | undefined;
  while (!release && Date.now() < deadline) {
    release = await tryAcquireFileLease(lock);
    if (!release) await delay(60);
  }
  if (!release) throw new DesignError('service_unavailable', 'Another Helpra Design command is updating this login.');
  try {
    const content = await readPrivateFile(filename, 16 * 1024);
    let stored = content === undefined ? undefined : decodeCredential(content, issuer, credentialsOnDisk);
    const account = createHash('sha256').update(directory).update('\0').update(issuer).digest('hex');
    const vault = stored?.kind === 'vault' ? await openCredentialVault(account, true)
      : stored ? undefined : await openCredentialVault(account, false);
    return await run({
      async read() {
        if (stored?.kind !== 'vault') return stored;
        const value = await vault?.getPassword().catch(() => { throw credentialVaultUnavailable(); });
        if (value != null) return decodeCredential(value, issuer, cliCredentialSchema);
      },
      async save(credential) {
        if (credential.issuer !== issuer) throw new DesignError('invalid_input', 'Credential issuer does not match this server.');
        const serialized = JSON.stringify(cliCredentialSchema.parse(credential));
        if (vault) {
          if (!stored) {
            const reference = { kind: 'vault', issuer } as const;
            await writePrivateFile(filename, JSON.stringify(reference) + '\n');
            stored = reference;
          }
          await vault.setPassword(serialized).catch(() => { throw credentialVaultUnavailable(); });
        } else {
          await writePrivateFile(filename, serialized + '\n');
          stored = credential;
        }
      },
      async remove() {
        if (!await inspectPrivateFile(filename)) return;
        if (stored?.kind === 'vault') await vault?.deletePassword().catch(() => { throw credentialVaultUnavailable(); });
        await rm(filename);
        await syncDirectory(directory);
        stored = undefined;
      },
    });
  } finally { release(); }
}
