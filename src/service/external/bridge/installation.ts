import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { bridgeIdSchema, bridgeProof, bridgePublicKeySchema, type BridgeChallenge } from '../../../contracts/bridge.js';
import { DesignError } from '../../../contracts/design-error.js';
import { tryAcquireFileLease } from '../../../project/file-lease.js';
import { credentialVaultUnavailable, openCredentialVault } from '../client/credential-vault.js';
import { ensurePrivateDirectory, ensurePrivateFile, prepareExternalState, readPrivateFile, writePrivateFile } from '../private-storage.js';
import type { BridgeLease } from './protocol.js';
import { bridgeHash } from './targets.js';

const keySchema = z.string().regex(/^MC4CAQAwBQYDK2VwBCIEI[A-Za-z0-9_-]{43}$/u);
const onDisk = z.strictObject({ installId: bridgeIdSchema, publicKey: bridgePublicKeySchema,
  privateKey: z.union([keySchema, z.literal('vault')]) });

export async function bridgeDirectory(origin: string) {
  const base = await prepareExternalState(process.env.HELPRA_DESIGN_BRIDGE_DIR ?? path.join(homedir(), '.helpra', 'design-bridge'));
  const directory = path.join(base, bridgeHash(origin));
  await ensurePrivateDirectory(directory);
  return directory;
}

export async function accountDirectory(directory: string, scope: { instanceId: string; ownerId: string }) {
  const result = path.join(directory, bridgeHash([scope.instanceId, scope.ownerId]));
  await ensurePrivateDirectory(result);
  return result;
}

export async function openInstallation(directory: string, origin: string) {
  const lock = path.join(directory, 'bridge.lease');
  await ensurePrivateFile(lock);
  const release = await tryAcquireFileLease(lock);
  if (!release) throw new DesignError('service_unavailable', 'A personal bridge is already running for this server on this installation.');
  try {
    const filename = path.join(directory, 'identity.json');
    const account = bridgeHash(['bridge-proof', directory, origin]);
    const source = await readPrivateFile(filename, 4096);
    let stored = source && onDisk.parse(JSON.parse(source));
    let privateKey: string;
    if (!stored) {
      const vault = await openCredentialVault(account, false);
      const pair = generateKeyPairSync('ed25519');
      privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
      stored = { installId: randomUUID(), publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
        privateKey: vault ? 'vault' : privateKey };
      if (vault) await vault.setPassword(privateKey).catch(() => { throw credentialVaultUnavailable(); });
      await writePrivateFile(filename, JSON.stringify(onDisk.parse(stored)));
    } else if (stored.privateKey === 'vault') {
      const vault = await openCredentialVault(account, true);
      const secret = await vault?.getPassword().catch(() => { throw credentialVaultUnavailable(); });
      const parsed = keySchema.safeParse(secret);
      if (!parsed.success) throw credentialVaultUnavailable();
      privateKey = parsed.data;
    } else privateKey = stored.privateKey;

    return {
      installId: stored.installId, publicKey: stored.publicKey, release,
      sign: (challenge: BridgeChallenge, lease?: BridgeLease) => sign(null, Buffer.from(bridgeProof(challenge, lease)),
        { key: Buffer.from(privateKey, 'base64url'), format: 'der', type: 'pkcs8' }).toString('base64url'),
    };
  } catch (error) {
    release();
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new DesignError('invalid_input', 'The saved bridge identity is unreadable.');
    throw error;
  }
}
