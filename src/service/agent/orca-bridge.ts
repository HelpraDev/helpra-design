import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { DesignError } from '../../contracts/common.js';
import { validateOrigin } from '../../contracts/origins.js';
import { acquireSourceLock } from '../../project/locks.js';
import { atomicProjectWrite, isMissing, readProjectBytes } from '../../project/paths.js';
import { discoverOrca, orcaCommand, resolveOrcaCli, sendToOrca, type OrcaCommand } from './orca.js';
import { dispatchPayloadSchema } from './payload.js';
import { orcaAddress, orcaIdentity, sameOrcaIdentity, terminalRef, type OrcaIdentity } from './orca-recipient.js';

const eventSchema = z.strictObject({ attempt: z.number().int().positive(), payload: dispatchPayloadSchema });
const outcomeSchema = z.strictObject({
  delivered: z.boolean(), messageId: z.string().optional(), uncertain: z.boolean().optional(),
});

export async function* commentEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 12 * 1024 * 1024) throw new DesignError('resource_limit', 'Bridge event is too large');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = block.split('\n');
        if (!lines.includes('event: comment')) continue;
        const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
        const event = eventSchema.safeParse(JSON.parse(data));
        if (!event.success) throw new DesignError('invalid_input', 'Invalid bridge event');
        yield event.data;
      }
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

async function saved<T>(directory: string, file: string, schema: z.ZodType<T>) {
  try { return schema.parse(JSON.parse((await readProjectBytes(directory, file, true)).toString())); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

async function uniqueBridgeRecipient(run: OrcaCommand, origin: string, signal?: AbortSignal, bridgeTargetRef?: string) {
  const targets = await discoverOrca(run, origin, 'Electron/1.0', { signal, legacyBridge: true, bridgeTargetRef }).catch(() => []);
  return targets.length === 1 ? targets[0] : undefined;
}

export async function forwardBridgeEvent(event: z.infer<typeof eventSchema>, options: {
  origin: string; targetRef: string; directory: string; run: OrcaCommand; shutdown?: AbortSignal;
  expectedIdentity: OrcaIdentity;
}): Promise<z.infer<typeof outcomeSchema>> {
  const { payload, attempt } = event;
  const { shutdown } = options;
  shutdown?.throwIfAborted();
  if (new URL(payload.deepLink).origin !== options.origin || payload.targetAgentId !== options.targetRef) {
    return { delivered: false };
  }
  const filename = `orca-bridge/outcomes/${payload.dispatchId}.${attempt}.json`;
  const previous = await saved(options.directory, filename, outcomeSchema);
  if (previous) return previous;
  const target = await uniqueBridgeRecipient(options.run, options.origin, shutdown, options.targetRef);
  shutdown?.throwIfAborted();
  if (target?.currentAgent.targetRef !== options.targetRef || !sameOrcaIdentity(options.expectedIdentity, orcaIdentity(target, 'bridge'))) {
    return { delivered: false };
  }
  const unknown = { delivered: false, uncertain: true };
  await atomicProjectWrite(options.directory, filename, JSON.stringify(unknown), true, shutdown && (() => shutdown.throwIfAborted()));
  let outcome: z.infer<typeof outcomeSchema>;
  try {
    const messageId = await sendToOrca(options.run, options.directory, orcaAddress(options.expectedIdentity, options.targetRef), payload);
    outcome = { delivered: true, ...(messageId ? { messageId } : {}) };
  } catch (error) {
    outcome = error instanceof DesignError ? { delivered: false } : unknown;
  }
  await atomicProjectWrite(options.directory, filename, JSON.stringify(outcome), true);
  return outcome;
}

export async function runOrcaBridge(options: {
  directory: string; origin: string; token: string; signal: AbortSignal; allowPrivateHttp?: boolean;
  command?: OrcaCommand; request?: typeof fetch;
}): Promise<void> {
  validateOrigin(options.origin, 'remote', options.allowPrivateHttp);
  if (!options.token) throw new DesignError('unauthorized', 'Set DESIGN_AGENT_TOKEN for the bridge');
  const { directory, origin, signal } = options;
  const request = options.request ?? fetch;
  const executable = options.command ? undefined : await resolveOrcaCli();
  const run = options.command ?? (executable && orcaCommand(executable));
  if (!run) throw new DesignError('service_unavailable', 'Orca CLI was not found');
  const originKey = createHash('sha256').update(origin).digest('hex');
  const key = `orca-bridge/${originKey}.json`;
  const release = await acquireSourceLock(directory, `orca-bridge/${originKey}.lock`);
  const headers = { Authorization: 'Bearer ' + options.token, 'Content-Type': 'application/json' };
  try {
    const bridgeId = await saved(directory, key, z.uuid({ version: 'v4' })) ?? randomUUID();
    await atomicProjectWrite(directory, key, JSON.stringify(bridgeId), true);
    while (!signal.aborted) {
      const target = await uniqueBridgeRecipient(run, origin, signal);
      if (signal.aborted) break;
      if (target) {
        const { agentName, targetRef } = target.currentAgent;
        const expectedIdentity = orcaIdentity(target, 'bridge');
        const provenance = 'orcaBotChat' in expectedIdentity ? { botChat: expectedIdentity.orcaBotChat }
          : terminalRef.test(targetRef) ? {} : { standalone: true };
        const renew = new AbortController();
        const streamSignal = AbortSignal.any([signal, renew.signal]);
        let checking = false;
        const watch = setInterval(() => {
          if (checking) return;
          checking = true;
          void uniqueBridgeRecipient(run, origin, streamSignal, targetRef).then(current => {
            if (current?.currentAgent.targetRef !== targetRef || !sameOrcaIdentity(expectedIdentity, orcaIdentity(current, 'bridge'))) renew.abort();
          }).finally(() => { checking = false; });
        }, 4000);
        try {
          const response = await request(origin + '/api/orca-bridge/events', {
            method: 'POST', redirect: 'error', headers,
            body: JSON.stringify({ bridgeId, agentName, targetRef, ...provenance }),
            signal: streamSignal,
          });
          if (response.status === 401 || response.status === 403) throw new DesignError('unauthorized', 'Remote server rejected the bridge credential');
          if (!response.ok || !response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
            await response.body?.cancel();
            throw new DesignError('service_unavailable', 'Remote server did not open the bridge stream');
          }
          for await (const event of commentEvents(response.body)) {
            // Stream renewal closes the subscription while this event remains in flight.
            const result = await forwardBridgeEvent(event, { origin, directory, run, targetRef, expectedIdentity, shutdown: signal });
            if (signal.aborted) break;
            const ack = await request(`${origin}/api/orca-bridge/${event.payload.dispatchId}/result`, {
              method: 'POST', redirect: 'error', headers, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
              body: JSON.stringify({ bridgeId, attempt: event.attempt, ...result }),
            });
            await ack.body?.cancel();
            if (ack.status === 401 || ack.status === 403) throw new DesignError('unauthorized', 'Remote server rejected the bridge credential');
            if (!ack.ok) throw new DesignError('service_unavailable', 'Remote server did not acknowledge the receipt');
          }
        } catch (error) {
          if (error instanceof DesignError && error.code === 'unauthorized') throw error;
        } finally { clearInterval(watch); renew.abort(); }
      }
      await delay(2000, undefined, { signal }).catch(() => undefined);
    }
  } finally { await release(); }
}
