import type { ServerResponse } from 'node:http';

export async function whileResponseOpen(response: ServerResponse, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const close = () => { if (!response.writableFinished) controller.abort(); };
  response.once('close', close);
  if (response.destroyed) close();
  try { await run(controller.signal); }
  finally { response.off('close', close); }
}
