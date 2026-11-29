import { Agent, request } from 'node:http';

// An explicit agent keeps local IPC and its credentials off environment proxies.
const loopbackAgent = new Agent({ keepAlive: true });

export function requestLoopback(url: string, init: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
} = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { ...init, agent: loopbackAgent }, incoming => {
      const status = incoming.statusCode ?? 503;
      if (status >= 300 && status < 400) {
        incoming.resume();
        reject(new Error('Unexpected redirect from the local Helpra Design service.'));
        return;
      }
      const parts: Buffer[] = [];
      incoming.on('data', (part: Buffer) => parts.push(part));
      incoming.once('error', reject);
      incoming.once('end', () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const body = status === 204 || status === 205 ? null : Buffer.concat(parts);
        resolve(new Response(body, { status, headers }));
      });
    });
    outgoing.once('error', reject);
    outgoing.end(init.body);
  });
}
