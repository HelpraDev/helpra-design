import { once } from 'node:events';
import { createServer } from 'node:http';
import { oauthPaths, opaqueValue } from '../../../contracts/external-credentials.js';
import { DesignError } from '../../../contracts/design-error.js';
import { sendCallbackPage } from './loopback-page.js';

type Callback = { code: string } | { denied: true };
type CallbackResult = { kind: 'success' | 'cancelled' } | { kind: 'error'; error: unknown };
type RedeemCode = (code: string, redirectUri: string) => Promise<void>;
const host = '127.0.0.1';

function readCallback(target: string, origin: string, issuer: string, state: string): Callback | undefined {
  if (!target.startsWith(oauthPaths.callback + '?') || target.length > 4096 || target.includes('#')) return;
  const url = new URL(target, origin);
  const params = url.searchParams;
  if (params.size !== 3 || params.get('iss') !== issuer || params.get('state') !== state) return;
  const code = opaqueValue.safeParse(params.get('code'));
  if (code.success) return { code: code.data };
  if (params.get('error') === 'access_denied') return { denied: true };
}

async function redeemCode(redeem: RedeemCode, code: string, redirectUri: string, signal: AbortSignal): Promise<CallbackResult> {
  try {
    await redeem(code, redirectUri);
    return { kind: 'success' };
  } catch (error) {
    return signal.aborted ? { kind: 'cancelled' } : { kind: 'error', error };
  }
}

export async function startLoopbackCallback(issuer: string, state: string, signal: AbortSignal, redeem: RedeemCode) {
  let complete: (result: CallbackResult | undefined) => void = () => {};
  const result = new Promise<CallbackResult | undefined>(resolve => { complete = resolve; });
  let origin = '';
  let expectedHost = '';
  let received = false;
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 1000, maxHeaderSize: 8192 },
    async (request, response) => {
      const verified = request.method === 'GET' && request.headersDistinct.host?.length === 1 && request.headers.host === expectedHost
        ? readCallback(request.url ?? '', origin, issuer, state) : undefined;
      const language = request.headers['accept-language'];
      if (!verified || received || signal.aborted) return sendCallbackPage(response, 'invalid', issuer, language);
      received = true;
      const outcome = 'denied' in verified ? { kind: 'cancelled' } as const
        : await redeemCode(redeem, verified.code, origin + oauthPaths.callback, signal);
      // The browser may close during redemption. The CLI still needs its result.
      if (response.destroyed) return complete(outcome);
      response.once('close', () => complete(outcome));
      sendCallbackPage(response, outcome.kind, issuer, language);
    });
  server.maxConnections = 12;
  server.listen(0, host);
  await once(server, 'listening');
  const bound = server.address();
  if (!bound || typeof bound === 'string') {
    server.close();
    throw new DesignError('service_unavailable', 'Could not start the Helpra Design callback listener.');
  }
  expectedHost = host + ':' + bound.port;
  origin = 'http://' + expectedHost;
  const abort = () => { if (!received) complete(undefined); };
  const timer = setTimeout(abort, 10 * 60_000);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return { redirectUri: origin + oauthPaths.callback, result,
    async close() {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      complete(undefined);
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
