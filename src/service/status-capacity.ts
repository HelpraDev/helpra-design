import type { Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { DesignError } from '../contracts/common.js';

/** Admit fresh requests by evicting unfinished or waiting connections, never active work. */
export function installIngressGuard(server: Server) {
 const sockets = new Map<Socket, number>();
 server.on('connection', socket => {
  if (sockets.size >= 64) {
   const victim = [...sockets].find(([, active]) => active === 0)?.[0];
   if (!victim) { socket.destroy(); return; }
   sockets.delete(victim); victim.destroy();
  }
  sockets.set(socket, 0);
  socket.once('close', () => sockets.delete(socket));
 });
 return (socket: Socket, active: boolean): void => {
  const count = sockets.get(socket);
  if (count !== undefined) sockets.set(socket, count + (active ? 1 : -1));
 };
}

/** At most two upstream forwards; waiting sockets do not consume response buffers. */
export function createForwardCapacity() {
 let active = 0;
 const waiting: Array<{ start: () => void }> = [];
 const release = (): void => {
  const next = waiting.shift();
  if (next) next.start(); else active--;
 };
 return async (response: ServerResponse): Promise<() => void> => {
  if (response.destroyed) throw new Error('connection closed');
  if (active >= 2) await new Promise<void>((resolve, reject) => {
   const item = { start: () => { clearTimeout(timer); response.off('close', cancel); resolve(); } };
   const cancel = (): void => { clearTimeout(timer); const index = waiting.indexOf(item); if (index >= 0) waiting.splice(index, 1); reject(new Error('connection closed')); };
   const timer = setTimeout(() => { response.off('close', cancel); cancel(); }, 30000);
   waiting.push(item); response.once('close', cancel);
  });
  else active++;
  let done = false;
  return () => { if (!done) { done = true; release(); } };
 };
}

/** Bound stalled storage operations independently from forwarding capacity. */
export function createStatusCapacity() {
 let active = 0;
 return async <T>(read: () => Promise<T>): Promise<T> => {
  if (active >= 4) throw new DesignError('service_unavailable', 'Publication state is unavailable');
  active++;
  const pending = Promise.resolve().then(read).finally(() => { active--; });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
   return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new DesignError('service_unavailable', 'Publication state is unavailable')), 5000);
   })]);
  } finally { if (timeout) clearTimeout(timeout); }
 };
}
