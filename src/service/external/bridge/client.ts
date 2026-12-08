import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { bridgeChallengeSchema, bridgeHeartbeatMs, bridgeSessionHeaders } from '../../../contracts/bridge.js';
import { DesignError } from '../../../contracts/design-error.js';
import { deviceLabelSchema } from '../../../contracts/external-credentials.js';
import { AgentProviderError } from '../../agent/provider-contract.js';
import { missingCredential } from '../client/credentials.js';
import { BridgeClientHttp, BridgeHttpError, bridgeEvents } from './client-http.js';
import { accountDirectory, openInstallation } from './installation.js';
import { BridgeJournal } from './journal.js';
import { LocalBridgeProviders, unknownReport } from './local-providers.js';
import { bridgeCatalogSchema, heartbeatReply, nativeReceiptIdSchema, registerReply, workSchema, type BridgeWork } from './protocol.js';
import { bridgeHash } from './targets.js';

type Installation = Awaited<ReturnType<typeof openInstallation>>;
const nothing = z.null();

async function deliver(work: BridgeWork, client: BridgeClientHttp, providers: LocalBridgeProviders, journal: BridgeJournal, signal: AbortSignal) {
  const { dispatchId, attempt, payloadHash } = work;
  const key = { dispatchId, attempt, payloadHash };
  const saved = await journal.read(key);
  if (work.kind === 'recover') {
    await client.call('result', nothing, signal, { ...key, report: saved ?? unknownReport });
    return;
  }
  if (saved || bridgeHash(work.payload) !== payloadHash) {
    await client.call('decline', nothing, signal, { ...key, report: { outcome: { status: 'failed', code: 'protocol_mismatch', retry: 'none' } } });
    return;
  }
  let plan: Awaited<ReturnType<LocalBridgeProviders['prepare']>>;
  try { plan = await providers.prepare(work, signal); }
  catch (error) {
    const code = error instanceof AgentProviderError ? error.code : 'delivery_failed';
    const retry = error instanceof AgentProviderError ? error.retry : 'none';
    await client.call('decline', nothing, signal, { ...key, report: { outcome: { status: 'failed', code, retry } } });
    return;
  }
  let rejected = true;
  try {
    await client.call('started', nothing, signal, key);
    await journal.save(key, unknownReport);
    if (signal.aborted) return;
    rejected = false;
    const report = await plan.send().catch(() => unknownReport);
    const { outcome } = report;
    if (outcome.status === 'accepted' || outcome.status === 'queued') {
      outcome.externalMessageId = nativeReceiptIdSchema.safeParse(outcome.externalMessageId).data;
      outcome.externalRunId = nativeReceiptIdSchema.safeParse(outcome.externalRunId).data;
    }
    rejected = outcome.status === 'failed';
    await journal.save(key, report);
    await client.call('result', nothing, signal, { ...key, report });
  } finally { await plan.finish?.(rejected).catch(() => undefined); }
}

interface BridgeOptions {
  origin: string;
  directory: string;
  access(): Promise<string>;
  deviceLabel?: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

async function session(options: BridgeOptions, installation: Installation, token: string, lastId: string | undefined, callbacks: {
  present(): void; cursor(id: string): void;
}) {
  const { origin, signal: stop } = options;
  const initial = new BridgeClientHttp(origin, token);
  const installId = installation.installId;
  const challenge = await initial.call('challenge', bridgeChallengeSchema, stop, { installId });
  if (challenge.origin !== origin || challenge.installId !== installId) throw new DesignError('forbidden', 'Bridge registration belongs to another server.');
  const lease = await initial.call('register', registerReply, stop, { installId, nonce: challenge.nonce, publicKey: installation.publicKey,
    proof: installation.sign(challenge), deviceLabel: options.deviceLabel ?? deviceLabelSchema.safeParse(hostname().slice(0, 80)).data ?? 'Helpra Design' });
  const { ownerId, instanceId } = challenge;
  const catalog = await initial.call('projects', bridgeCatalogSchema, stop);
  if (catalog.instanceId !== instanceId || catalog.ownerId !== ownerId) throw new DesignError('forbidden', 'Bridge account changed during registration.');
  let projects = catalog.projects;
  const directory = await accountDirectory(options.directory, { ownerId, instanceId });
  const providers = new LocalBridgeProviders(origin, directory, options.env);
  const journal = new BridgeJournal(directory);
  const client = new BridgeClientHttp(origin, token, {
    [bridgeSessionHeaders.id]: lease.sessionId, [bridgeSessionHeaders.generation]: String(lease.generation),
    [bridgeSessionHeaders.proof]: installation.sign(challenge, lease),
  });
  const controller = new AbortController();
  const signal = controller.signal;
  const abort = () => controller.abort();
  const expires = token.startsWith('hda_') ? setTimeout(abort, Math.max(0, lease.credentialExpiresAt - Date.now() - 20_000)) : undefined;
  stop.addEventListener('abort', abort, { once: true });
  if (stop.aborted) abort();
  let failure: unknown;
  const interrupt = (error: unknown) => { if (!signal.aborted) failure = error; abort(); };
  let pumping: Promise<void> | undefined;
  let pending = false;
  let advertised = false;
  function wake() {
    pending = true;
    if (!advertised || pumping || signal.aborted) return;
    pumping = (async () => {
      while (pending && !signal.aborted) {
        pending = false;
        while (!signal.aborted) {
          const work = await client.call('next', workSchema.nullable(), signal, {});
          if (!work) break;
          await deliver(work, client, providers, journal, signal);
        }
      }
    })().catch(interrupt).finally(() => { pumping = undefined; if (pending && !signal.aborted) wake(); });
  }
  let pulse: Promise<void> | undefined;
  try {
    const stream = await client.events(controller, lastId);
    pulse = (async () => {
      while (!signal.aborted) {
        const began = Date.now();
        const discovery = await providers.discover(projects, signal);
        const renewed = await client.call('heartbeat', heartbeatReply, signal, discovery);
        projects = renewed.projects;
        advertised = true;
        callbacks.present();
        wake();
        await delay(Math.max(0, bridgeHeartbeatMs - (Date.now() - began)), undefined, { signal });
      }
    })().catch(interrupt);
    for await (const event of bridgeEvents(stream, controller)) {
      if (event.id) callbacks.cursor(event.id);
      wake();
    }
  } catch (error) {
    if (!signal.aborted) failure = error;
  } finally {
    abort();
    clearTimeout(expires);
    stop.removeEventListener('abort', abort);
    await Promise.all([pulse, pumping]);
  }
  if (failure) throw failure;
}

export async function runPersonalBridge(options: BridgeOptions): Promise<void> {
  const installation = await openInstallation(options.directory, options.origin);
  const { signal } = options;
  let cursor: string | undefined;
  let invalidToken: string | undefined;
  let backoff = 500;
  let announced = false;
  try {
    while (!signal.aborted) {
      const token = await options.access();
      if (token === invalidToken) throw missingCredential();
      try {
        await session(options, installation, token, cursor, {
          cursor: id => { cursor = id; },
          present: () => {
            backoff = 500;
            if (announced) return;
            announced = true;
            process.stderr.write(`Personal bridge connected to ${options.origin}.\n`);
          },
        });
      } catch (error) {
        if (error instanceof BridgeHttpError && error.status === 401) invalidToken = token;
        else if (error instanceof BridgeHttpError && (error.status === 403 || error.status === 404 && ['challenge', 'register'].includes(error.route))
          || error instanceof DesignError && error.code === 'forbidden') {
          throw new DesignError('forbidden', 'This server or credential does not permit this personal bridge installation.');
        }
      }
      if (!signal.aborted) await delay(backoff + Math.random() * 300, undefined, { signal }).catch(() => undefined);
      backoff = Math.min(backoff * 2, 15_000);
    }
  } finally { installation.release(); }
}
