import type { ServerResponse } from 'node:http';
import { bridgeProviderSchema } from '../../../contracts/bridge.js';
import { DesignError } from '../../../contracts/design-error.js';
import { unavailableTarget } from '../policy.js';
import type { Revocation } from '../revocation.js';
import type { ExternalStore } from '../store.js';
import { sameProject, type BridgeDiscovery, type BridgeIdentity, type BridgePeer, type BridgeProject, type LiveInstallation } from './protocol.js';
import { matchesBridge } from './register.js';
import { bridgeHash } from './targets.js';

interface Stream {
  peer: BridgePeer;
  response: ServerResponse;
  signature: string;
  projects: BridgeProject[];
  advertised: boolean;
  discoveries: BridgeDiscovery[];
  discoveryOverflow?: boolean;
  roster?: string;
  notify(): void;
}

const maxStreams = 64;
const peerKey = (ownerId: string, installId: string) => ownerId + ':' + installId;

export class BridgeStreams {
  private readonly live = new Map<string, Stream>();
  private readonly sessions = new Map<string, Stream>();

  constructor(private readonly store: ExternalStore, private readonly revocation: Revocation) {}

  replace(peer: BridgePeer) {
    const previous = this.live.get(peerKey(peer.ownerId, peer.installId));
    if (previous && previous.peer.generation < peer.generation) previous.response.end();
  }

  active(identity: BridgeIdentity, sessionId: string, generation: number, signature: string) {
    const stream = this.sessions.get(sessionId);
    if (!stream || stream.response.writableEnded || stream.signature !== signature || !matchesBridge(stream.peer, identity, generation)) throw unavailableTarget();
    return stream;
  }

  isLive(peer: LiveInstallation) {
    const stream = this.live.get(peerKey(peer.ownerId, peer.installId));
    return !!stream && !stream.response.writableEnded && stream.peer.sessionId === peer.sessionId;
  }

  discoveries(leases: readonly LiveInstallation[], project: BridgeProject) {
    return leases.flatMap(lease => {
      if (!this.isLive(lease)) return [];
      const stream = this.sessions.get(lease.sessionId);
      if (!stream) return [];
      const states = stream.discoveries.filter(row => sameProject(row.project, project));
      if (stream.discoveryOverflow && stream.projects.some(allowed => sameProject(allowed, project))) {
        for (const providerId of bridgeProviderSchema.options) {
          if (!states.some(state => state.providerId === providerId)) states.push({ project, providerId, state: 'discovery_failed' });
        }
      }
      return states;
    });
  }

  presenceVersion(ownerId: string): string {
    return bridgeHash([...this.live.values()].filter(stream => stream.peer.ownerId === ownerId && !stream.response.writableEnded)
      .map(stream => [stream.peer.sessionId, stream.roster]));
  }

  signal(ownerId: string, installId: string) {
    this.live.get(peerKey(ownerId, installId))?.notify();
  }

  async open(response: ServerResponse, peer: BridgePeer, signature: string, authorize: (stream: Stream) => Promise<void>) {
    if (!await this.store.bridge({ action: 'check', peer, now: Date.now() })) throw unavailableTarget();
    const key = peerKey(peer.ownerId, peer.installId);
    if (this.live.size >= maxStreams && !this.live.has(key)) throw new DesignError('resource_limit', 'Bridge stream capacity is full.');
    if (response.destroyed) return;
    const old = this.live.get(key);
    if (old && old.peer.generation >= peer.generation) throw unavailableTarget();
    old?.response.end();
    let sequence = 0;
    const write = (value: string) => {
      if (!response.writableEnded && !response.write(value)) response.end();
    };
    const stream: Stream = { peer, response, signature, projects: [], discoveries: [], advertised: false,
      notify: () => write(`id: ${peer.generation}:${++sequence}\nevent: work\ndata: {}\n\n`) };
    this.live.set(key, stream);
    this.sessions.set(peer.sessionId, stream);
    const untrack = this.revocation.track(async () => {
      if (!await this.store.bridge({ action: 'check', peer, now: Date.now() })) throw unavailableTarget();
      await authorize(stream);
    }, () => response.end());
    const interval = setInterval(() => write(': heartbeat\n\n'), 8000);
    interval.unref();
    response.once('close', () => {
      if (this.live.get(key) === stream) this.live.delete(key);
      this.sessions.delete(peer.sessionId);
      untrack();
      clearInterval(interval);
      void this.store.bridge({ action: 'disconnect', peer, now: Date.now() }).catch(() => undefined);
    });
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no' });
    write('event: ready\ndata: {}\n\n');
  }

  close() {
    for (const { response } of this.live.values()) response.end();
  }
}
