import { z } from 'zod';
import { bridgePath } from '../../../contracts/bridge.js';
import { DesignError } from '../../../contracts/design-error.js';
import { externalFetch } from '../client/http.js';
import { bridgeResponseLimit } from './protocol.js';

export class BridgeHttpError extends Error {
  constructor(readonly status: number, readonly route: string) { super('Bridge request failed.'); }
}

export class BridgeClientHttp {
  constructor(private readonly origin: string, private readonly token: string, private readonly sessionHeaders: Record<string, string> = {}) {}

  private headers() { return { Authorization: 'Bearer ' + this.token, ...this.sessionHeaders }; }

  async call<T>(route: string, schema: z.ZodType<T>, signal: AbortSignal, input?: unknown): Promise<T> {
    const response = await externalFetch(this.origin, bridgePath + '/' + route, input === undefined
      ? { headers: this.headers() }
      : { method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(input) }, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new BridgeHttpError(response.status, route);
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const reader = response.body?.getReader();
    let text = '';
    let size = 0;
    try {
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > bridgeResponseLimit) throw new Error('Bridge response exceeds its byte limit.');
        text += decoder.decode(chunk.value, { stream: true });
      }
      const parsed = z.strictObject({ ok: z.literal(true), data: schema }).parse(JSON.parse(text + decoder.decode()));
      return parsed.data;
    } catch {
      throw new DesignError('service_unavailable', 'The selected server returned an invalid bridge response.');
    } finally { await reader?.cancel().catch(() => undefined); }
  }

  async events(controller: AbortController, lastId?: string) {
    const deadline = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(this.origin + bridgePath + '/events', {
        headers: { ...this.headers(), Accept: 'text/event-stream', ...(lastId ? { 'Last-Event-ID': lastId } : {}) },
        credentials: 'omit', redirect: 'error', signal: controller.signal,
      });
      if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();
        throw new BridgeHttpError(response.status, 'events');
      }
      return response.body;
    } finally { clearTimeout(deadline); }
  }
}

export async function* bridgeEvents(body: ReadableStream<Uint8Array>, controller: AbortController) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let idle: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      idle = setTimeout(() => controller.abort(), 25_000);
      const chunk = await reader.read();
      clearTimeout(idle);
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const event = buffer.slice(0, end).split('\n');
        buffer = buffer.slice(end + 2);
        if (event.includes('event: ready') || event.includes('event: work')) {
          const id = event.find(line => /^id: \d+:\d+$/.test(line))?.slice(4);
          yield { id };
        }
        end = buffer.indexOf('\n\n');
      }
      if (buffer.length > 8192) throw new DesignError('invalid_input', 'Invalid bridge event.');
    }
  } finally { clearTimeout(idle); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
