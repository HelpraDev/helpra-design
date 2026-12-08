import { STATUS_CODES, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { ExternalHttpRequestLog, logUnparsedRequestTimeout } from './http-diagnostics.js';

export const externalHttpTimeouts = {
  headersTimeout: 10_000,
  requestTimeout: 15_000,
  connectionsCheckingInterval: 1000,
  keepAliveTimeout: 5000,
  receivingIdleTimeout: 15_000,
  responseIdleTimeout: 120_000,
};
export type ExternalHttpTimeouts = Partial<typeof externalHttpTimeouts>;

type ActiveRequest = { request: IncomingMessage; log: ExternalHttpRequestLog };
type Connection = { started: number; idle: boolean; active: Set<ActiveRequest>; resumeReceipt(): void };

function pendingInput({ active }: Connection): ActiveRequest | undefined {
  for (const entry of active) if (!entry.request.complete) return entry;
}

export function externalHttpTransport(overrides: ExternalHttpTimeouts = {}) {
  const { receivingIdleTimeout, responseIdleTimeout, ...serverOptions } = { ...externalHttpTimeouts, ...overrides };
  const connections = new WeakMap<Socket, Connection>();
  function connection(socket: Socket): Connection {
    const existing = connections.get(socket);
    if (existing) return existing;
    const current: Connection = {
      started: performance.now(), idle: false, active: new Set(),
      resumeReceipt() {
        current.idle = false;
        current.started = performance.now();
        socket.setTimeout(receivingIdleTimeout);
      },
    };
    connections.set(socket, current);
    return current;
  }

  function observe(server: Server): void {
    // Node bounds receipt of headers and the whole request separately from socket inactivity.
    // Keep the shorter socket timeout before parsing headers, then apply a response timeout.
    server.setTimeout(receivingIdleTimeout, socket => {
      if (socket.destroyed) return;
      const state = connection(socket);
      const incoming = pendingInput(state);
      if (incoming) incoming.log.timeout('request_receive_timeout');
      else if (!state.active.size && !state.idle) logUnparsedRequestTimeout(state.started);
      socket.destroy();
    });
    server.on('connection', connection);
    server.on('secureConnection', connection);
    server.on('clientError', (error: NodeJS.ErrnoException, socket: Socket) => {
      if (socket.destroyed) return;
      const state = connection(socket);
      const current = state.active.values().next().value;
      const receiveTimedOut = error.code === 'ERR_HTTP_REQUEST_TIMEOUT';
      let committed: number | null = null;
      // Match Node's parser responses and avoid writing to an already-started response.
      if (socket.writable && (current?.log.committedStatus ?? null) === null) {
        committed = receiveTimedOut ? 408
          : error.code === 'HPE_HEADER_OVERFLOW' ? 431 : error.code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW' ? 413 : 400;
        socket.write(`HTTP/1.1 ${committed} ${STATUS_CODES[committed]}\r\nConnection: close\r\n\r\n`);
      }
      if (receiveTimedOut) {
        const incoming = pendingInput(state);
        if (incoming) incoming.log.timeout('request_receive_timeout', committed ?? incoming.log.committedStatus);
        else logUnparsedRequestTimeout(state.started, committed);
      }
      socket.destroy();
    });
  }

  function listener(handle: RequestListener): RequestListener {
    return (request, response) => {
      const socket = request.socket;
      const state = connection(socket);
      if (state.idle) {
        socket.off('data', state.resumeReceipt);
        state.idle = false;
      }
      const log = new ExternalHttpRequestLog(request, response);
      const active = { request, log };
      state.active.add(active);
      const complete = () => {
        // Node can finish a response and continue reading its request body.
        if (!socket.destroyed && (!response.writableFinished || !request.complete)) return;
        response.off('finish', complete);
        response.off('close', complete);
        request.off('end', complete);
        request.off('close', complete);
        if (state.active.delete(active) && !state.active.size && !socket.destroyed) {
          state.idle = true;
          // On reuse Node restores server.timeout when the next headers finish.
          // Restore it on the first bytes too, while those headers are still incomplete.
          socket.prependOnceListener('data', state.resumeReceipt);
        }
      };
      response.once('finish', complete);
      response.once('close', complete);
      request.once('end', complete);
      request.once('close', complete);
      response.setTimeout(responseIdleTimeout, () => {
        log.timeout(request.complete ? 'response_idle_timeout' : 'request_receive_timeout');
        socket.destroy();
      });
      log.run(() => handle(request, response));
    };
  }

  return { serverOptions, observe, listener };
}
