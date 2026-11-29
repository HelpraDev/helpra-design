import { request } from 'node:http';
import { z } from 'zod';
import { publicationMetadataSchema } from '../contracts/publication.schemas.js';
import type { PublicationStatusResult } from '../contracts/publication-status.types.js';

const responseSchema = z.object({ ok: z.literal(true), data: z.object({ publication: z.array(publicationMetadataSchema).length(2) }) });

/** Only the initialized main service can supply current metadata; one-second budget. */
export async function currentPublication(mainOrigin: string, controlOrigin: string, agentToken: string): Promise<PublicationStatusResult['currentPublication']> {
 try {
  const body = await new Promise<string>((resolve, reject) => {
   const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 1000);
   const finish = (): void => clearTimeout(timer);
   const outgoing = request(new URL('/api/identity', mainOrigin), { method: 'GET', signal: controller.signal, headers: { Host: new URL(controlOrigin).host, Authorization: `Bearer ${agentToken}` } }, incoming => {
    const chunks: Buffer[] = []; let size = 0;
    incoming.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 65536) incoming.destroy(); else chunks.push(chunk); });
    incoming.once('error', error => { finish(); reject(error); });
    incoming.once('end', () => {
     finish();
     if (incoming.statusCode === 200) resolve(Buffer.concat(chunks).toString('utf8'));
     else reject(new Error('unavailable'));
    });
   });
   outgoing.once('error', error => { finish(); reject(error); }); outgoing.end();
  });
  const catalogs = responseSchema.parse(JSON.parse(body) as unknown).data.publication;
  if (new Set(catalogs.map(item => item.catalogId)).size !== 2) return { state: 'unknown' };
  return { state: 'known', observedAt: new Date().toISOString(), catalogs };
 } catch { return { state: 'unknown' }; }
}
