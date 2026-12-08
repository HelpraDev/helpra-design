import { existsSync, writeFileSync } from 'node:fs';

const fetchRequest = globalThis.fetch;
const once = process.env.HELPRA_TEST_LOST_BRIDGE_RESULT;
globalThis.fetch = async (input, init) => {
  if (once && typeof input === 'string' && input.endsWith('/api/bridge/result') && !existsSync(once)) {
    writeFileSync(once, 'dropped');
    throw new Error('Synthetic connection loss before acknowledging a local IDE result');
  }
  return fetchRequest(input, init);
};
