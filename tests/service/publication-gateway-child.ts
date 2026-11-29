import { z } from 'zod';
import { createPublicationGateway } from '../../src/service/publication-gateway.js';

const configuration = z.object({
 controlOrigin: z.string(), mainOrigin: z.string(), agentToken: z.string(), publisherToken: z.string(),
 directories: z.object({ requestDirectory: z.string(), resultDirectory: z.string(), identityDirectory: z.string(), reservationDirectory: z.string(), recordDirectory: z.string() }),
}).parse(JSON.parse(process.env.STATUS_FIXTURE_OPTIONS ?? 'null') as unknown);
const server = createPublicationGateway(configuration);
let baseline = 0, peak = 0, cpu = process.cpuUsage();
const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
process.on('message', (message: unknown) => {
 if (message === 'start') { baseline = process.memoryUsage().rss; peak = baseline; cpu = process.cpuUsage(); process.send?.({ kind: 'started' }); }
 if (message === 'report') { const elapsed = process.cpuUsage(cpu); process.send?.({ kind: 'report', baseline, peak, cpuMicros: elapsed.user + elapsed.system }); }
 if (message === 'stop') { clearInterval(timer); server.close(() => process.exit(0)); }
});
server.listen(0, '127.0.0.1', () => {
 const address = server.address();
 if (!address || typeof address === 'string') process.exit(1);
 process.send?.({ kind: 'ready', port: address.port });
});
