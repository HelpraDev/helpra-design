import './application-slot-lease.js';
import { DesignError } from '../contracts/design-error.js';
import { createService } from './index.js';
import { failure } from './results.js';
import { readServerConfiguration } from './server-config.js';

async function main(): Promise<void> {
 const config = await readServerConfiguration(process.env);
 const service = await createService(config);
 process.stdout.write(`${JSON.stringify({ service: 'helpra-design', version: '0.1.0', mode: 'server', controlOrigin: service.controlOrigin, previewOrigin: service.previewOrigin })}\n`);
 let stopping = false;
 const stop = (): void => {
  if (stopping) return;
  stopping = true;
  void service.close().catch(() => { process.stderr.write('design_shutdown_failed\n'); process.exitCode = 1; });
 };
 process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
main().catch((error: unknown) => {
 process.stderr.write(error instanceof DesignError && error.code === 'external_state_conflict'
  ? `${JSON.stringify(failure(error))}\n` : 'design_startup_failed\n');
 process.exitCode = 1;
});
