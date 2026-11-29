import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { vi } from 'vitest';

/** Exercise the real Node handler without opening any listener or network connection. */
export async function inject(handler: (request: IncomingMessage, response: ServerResponse) => Promise<unknown>, target: string, options: { method?: string; body?: unknown; token?: string; host?: string } = {}) {
 const socket = new Socket(), request = new IncomingMessage(socket), response = new ServerResponse(request);
 request.method = options.method ?? 'GET'; request.url = target;
 request.headers = { host: options.host ?? '127.0.0.1:4310', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...(options.body ? { 'content-type': 'application/json' } : {}) };
 request.rawHeaders = Object.entries(request.headers).flatMap(([key, value]) => [key, String(value)]);
 let bytes = Buffer.alloc(0);
 const end = vi.spyOn(response, 'end').mockImplementation(chunk => {
  if (typeof chunk === 'string' || chunk instanceof Uint8Array) bytes = Buffer.from(chunk);
  return response;
 });
 if (options.body !== undefined) request.push(JSON.stringify(options.body)); request.push(null);
 try {
  await handler(request, response);
  return { status: response.statusCode, headers: response.getHeaders(), bytes, text: bytes.toString('utf8') };
 } finally { end.mockRestore(); response.destroy(); request.destroy(); socket.destroy(); }
}
