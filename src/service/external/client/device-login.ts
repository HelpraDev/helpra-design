import { setTimeout as delay } from 'node:timers/promises';
import { oauthPaths, deviceAuthorizationSchema, deviceGrantType } from '../../../contracts/external-credentials.js';
import { DesignError } from '../../../contracts/design-error.js';
import { exchange, NativeOAuthError, oauthForm } from './http.js';

async function pause(ms: number, signal: AbortSignal) {
  try { await delay(ms, undefined, { signal }); }
  catch { throw new DesignError('sign_in_cancelled', 'Sign-in was cancelled.'); }
}

export async function deviceLogin(issuer: string, parameters: URLSearchParams, signal: AbortSignal) {
  const reply = deviceAuthorizationSchema.safeParse(await oauthForm(issuer, oauthPaths.deviceAuthorization, parameters, signal));
  if (!reply.success || reply.data.verification_uri !== issuer + oauthPaths.device) {
    throw new DesignError('service_unavailable', 'The authorization server returned an invalid device sign-in response.');
  }
  const { device_code, user_code, verification_uri, expires_in } = reply.data;
  process.stderr.write(`Open ${verification_uri} and enter ${user_code}.\n`);
  const deadline = Date.now() + expires_in * 1000;
  let interval = reply.data.interval * 1000;
  let backoff = interval;
  while (Date.now() + backoff < deadline) {
    await pause(backoff, signal);
    try {
      return await exchange(issuer, 'mcp', { grant_type: deviceGrantType, device_code }, signal);
    } catch (error) {
      if (error instanceof NativeOAuthError) {
        if (error.code === 'access_denied') throw new DesignError('forbidden', 'Device sign-in was denied.');
        if (error.code === 'expired_token') break;
        if (error.code === 'slow_down') interval += 5000;
        else if (error.code !== 'authorization_pending') throw new DesignError('forbidden', 'The server rejected the device sign-in request.');
        backoff = interval;
      } else if (error instanceof DesignError && error.code === 'service_unavailable') {
        backoff = Math.max(interval, Math.min(backoff * 2, 60_000));
      } else throw error;
    }
  }
  throw new DesignError('unauthorized', 'The device code expired. Start sign-in again.');
}
