import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { validateOrigins } from '../contracts/origins.js';
import { createPublicationGateway } from './publication-gateway.js';

const environment = z.object({
 DESIGN_CONTROL_ORIGIN: z.string(), DESIGN_PREVIEW_ORIGIN: z.string(),
 DESIGN_MCP_TOKEN_FILE: z.string().min(1), DESIGN_PUBLISH_TOKEN_FILE: z.string().min(1),
 DESIGN_PUBLISH_REQUESTS_DIR: z.string().min(1), DESIGN_PUBLISH_RESULTS_DIR: z.string().min(1),
 DESIGN_PUBLISH_IDENTITY_DIR: z.string().min(1), DESIGN_PUBLISH_RESERVATIONS_DIR: z.string().min(1),
 DESIGN_PUBLISH_RECORDS_DIR: z.string().min(1),
});

async function secret(filename: string): Promise<string> {
 const token = (await readFile(filename, 'utf8')).replace(/\n$/, '');
 if (!/^[A-Za-z0-9_-]{43,}$/.test(token)) throw new Error('invalid credential');
 return token;
}

async function main(): Promise<void> {
 const env = environment.parse(process.env);
 validateOrigins({ controlOrigin: env.DESIGN_CONTROL_ORIGIN, previewOrigin: env.DESIGN_PREVIEW_ORIGIN }, 'server');
 const agentToken = await secret(env.DESIGN_MCP_TOKEN_FILE), publisherToken = await secret(env.DESIGN_PUBLISH_TOKEN_FILE);
 if (agentToken === publisherToken) throw new Error('credentials must differ');
 const server = createPublicationGateway({
  controlOrigin: env.DESIGN_CONTROL_ORIGIN, mainOrigin: 'http://helpra-design:4310', agentToken, publisherToken,
  directories: { requestDirectory: env.DESIGN_PUBLISH_REQUESTS_DIR, resultDirectory: env.DESIGN_PUBLISH_RESULTS_DIR,
   identityDirectory: env.DESIGN_PUBLISH_IDENTITY_DIR, reservationDirectory: env.DESIGN_PUBLISH_RESERVATIONS_DIR, recordDirectory: env.DESIGN_PUBLISH_RECORDS_DIR },
 });
 server.listen(4312, '0.0.0.0');
 const stop = (): void => { server.close(); };
 process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
main().catch(() => { process.stderr.write('publication_gateway_startup_failed\n'); process.exitCode = 1; });
