import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ticketLifetimeMs = 300000, transferLifetimeMs = 600000;

/** Scoped bearer tickets use an ephemeral process key; reconnecting clients can request a new ticket. */
export class SourceExportTickets {
 private readonly key = randomBytes(32);
 issue(origin: string, exportId: string, sha256: string, now = Date.now(), packageExpires = Infinity): { url: string; expiresAt: string } {
  const issued = Math.floor(now / 1000), signature = this.signature(exportId, sha256, issued);
  return { url: `${origin}/api/source-exports/${exportId}/${issued}-${signature}`, expiresAt: new Date(Math.min(issued * 1000 + ticketLifetimeMs, packageExpires)).toISOString() };
 }
 verify(exportId: string, sha256: string, token: string, packageExpires: number, now = Date.now()): number | undefined {
  const match = /^(\d{10,13})-([a-f0-9]{64})$/.exec(token);
  if (!match?.[1] || !match[2]) return undefined;
  const issued = Number(match[1]);
  if (!Number.isSafeInteger(issued) || issued * 1000 > now || now >= issued * 1000 + ticketLifetimeMs || now >= packageExpires) return undefined;
  const expected = Buffer.from(this.signature(exportId, sha256, issued), 'hex'), supplied = Buffer.from(match[2], 'hex');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;
  return Math.min(issued * 1000 + transferLifetimeMs, packageExpires);
 }
 private signature(exportId: string, sha256: string, issued: number): string {
  return createHmac('sha256', this.key).update(JSON.stringify([exportId, sha256, issued])).digest('hex');
 }
}
