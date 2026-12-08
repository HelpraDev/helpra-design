#!/usr/bin/env node
try {
  const { main } = await import('../dist/service/cli.js');
  await main();
} catch (error) {
  const { failure } = await import('../dist/service/results.js');
  process.stderr.write(`${JSON.stringify(failure(error))}\n`);
  process.exitCode = 1;
}
