import { randomUUID, verify } from 'node:crypto';
import { bridgeLeaseMs, bridgeProof, type BridgeChallenge } from '../../../contracts/bridge.js';
import { DesignError } from '../../../contracts/design-error.js';
import { unavailableTarget } from '../policy.js';
import { opaqueSecret } from '../oauth/grants.js';
import type { ExternalStore } from '../store.js';
import type { BridgeIdentity, BridgeLease, BridgePeer, registerInput } from './protocol.js';
import type { z } from 'zod';

type Registration = { challenge: BridgeChallenge; lease: BridgeLease; publicKey: string; peer: BridgePeer };
const nonceLifetime = 15_000;
const maxHandshakes = 256;

function verifyProof(publicKey: string, proof: string, message: string) {
  try {
    return verify(null, Buffer.from(message), { key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' }, Buffer.from(proof, 'base64url'));
  } catch { return false; }
}

export class BridgeRegistrations {
  private readonly challenges = new Map<string, { proof: BridgeChallenge; digest: string; expires: number }>();
  private readonly pending = new Map<string, Registration>();

  constructor(private readonly store: ExternalStore, private readonly instanceId: string) {}

  issue(identity: BridgeIdentity, installId: string) {
    this.prune();
    if (this.challenges.size >= maxHandshakes || [...this.challenges.values()].filter(item => item.proof.ownerId === identity.ownerId).length >= 16) {
      throw new DesignError('resource_limit', 'Bridge registration capacity is full.');
    }
    const { origin, ownerId, credentialRef, credentialDigest } = identity;
    const proof = { origin, instanceId: this.instanceId, ownerId, credentialRef, installId, nonce: opaqueSecret() };
    this.challenges.set(proof.nonce, { proof, digest: credentialDigest, expires: Date.now() + nonceLifetime });
    return proof;
  }

  async register(identity: BridgeIdentity, input: z.infer<typeof registerInput>) {
    this.prune();
    const pending = this.challenges.get(input.nonce);
    const challenge = pending?.proof;
    if (!challenge || pending.digest !== identity.credentialDigest || challenge.ownerId !== identity.ownerId ||
      challenge.installId !== input.installId || !verifyProof(input.publicKey, input.proof, bridgeProof(challenge))) throw unavailableTarget();
    this.challenges.delete(input.nonce);
    if (this.pending.size >= maxHandshakes) throw new DesignError('resource_limit', 'Bridge registration capacity is full.');
    const { origin, ownerId, credentialRef, credentialDigest } = identity;
    const { installId, publicKey, deviceLabel } = input;
    const lease = await this.store.bridge({ action: 'register', origin, ownerId, credentialRef, credentialDigest,
      installId, publicKey, deviceLabel, sessionId: randomUUID(), now: Date.now() });
    if (!lease) throw unavailableTarget();
    if (lease === 'limit') throw new DesignError('resource_limit', 'Too many bridge installations for this account.');
    const peer = { origin, ownerId, credentialRef, credentialDigest, installId, sessionId: lease.sessionId, generation: lease.generation };
    this.pending.set(lease.sessionId, { challenge, publicKey, lease, peer });
    return { peer, lease };
  }

  take(identity: BridgeIdentity, sessionId: string, generation: number, signature: string) {
    this.prune();
    const registration = this.pending.get(sessionId);
    if (!registration || !matchesBridge(registration.peer, identity, generation)
      || !verifyProof(registration.publicKey, signature, bridgeProof(registration.challenge, registration.lease))) throw unavailableTarget();
    this.pending.delete(sessionId);
    return registration.peer;
  }

  private prune() {
    const now = Date.now();
    for (const [key, value] of this.challenges) if (value.expires <= now) this.challenges.delete(key);
    for (const [key, value] of this.pending) if (value.lease.leaseExpires <= now || value.lease.leaseExpires > now + bridgeLeaseMs) this.pending.delete(key);
  }
}

export function matchesBridge(peer: BridgePeer, identity: BridgeIdentity, generation: number) {
  return peer.ownerId === identity.ownerId && peer.credentialRef === identity.credentialRef &&
    peer.credentialDigest === identity.credentialDigest && peer.origin === identity.origin && peer.generation === generation;
}
