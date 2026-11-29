#!/usr/bin/env node
import { register } from 'tsx/esm/api';

register();
try {
  const { main } = await import('../src/service/cli.ts');
  await main();
} catch (error) {
  const { failure } = await import('../src/service/results.ts');
  process.stderr.write(`${JSON.stringify(failure(error))}\n`);
  process.exitCode = 1;
}
