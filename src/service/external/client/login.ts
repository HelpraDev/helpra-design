import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { cliClientId, credentialScopes, deviceLabelSchema, oauthPaths, patSecretSchema, personalIdentitySchema, resourcePaths } from '../../../contracts/external-credentials.js';
import { DesignError } from '../../../contracts/design-error.js';
import { s256 } from '../oauth/input.js';
import { terminalPrompts } from '../prompts.js';
import { missingCredential, withCredentials } from './credentials.js';
import { deviceLogin } from './device-login.js';
import { exchange, externalFetch, NativeOAuthError } from './http.js';
import { startLoopbackCallback } from './loopback-callback.js';
import { externalAccess, saveAccess } from './refresh.js';

function hasLocalBrowser(): boolean {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT) return false;
  return process.platform === 'win32' || process.platform === 'darwin' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

async function openBrowser(url: string): Promise<boolean> {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
  child.unref();
  const exited = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('exit', code => resolve(code === 0));
  });
  // Desktop launchers can stay alive with the browser. Give them time to report a launch error.
  return Promise.race([exited, delay(1200, true, { ref: false })]);
}

function grantParameters(issuer: string, label: string): URLSearchParams {
  const result = new URLSearchParams({ client_id: cliClientId, scope: credentialScopes.join(' '), device_name: label });
  for (const route of Object.values(resourcePaths)) result.append('resource', issuer + route);
  return result;
}

async function browserLogin(issuer: string, parameters: URLSearchParams, signal: AbortSignal) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const callback = await startLoopbackCallback(issuer, state, signal, async (code, redirectUri) => {
    const tokens = await exchange(issuer, 'mcp', { grant_type: 'authorization_code', code,
      redirect_uri: redirectUri, code_verifier: verifier }, signal);
    await saveLogin(issuer, tokens);
  }).catch(() => undefined);
  if (!callback) return;
  try {
    const authorize = new URL(issuer + oauthPaths.authorize);
    authorize.search = new URLSearchParams([...parameters, ['response_type', 'code'], ['redirect_uri', callback.redirectUri],
      ['code_challenge', s256(verifier)], ['code_challenge_method', 'S256'], ['state', state]]).toString();
    if (signal.aborted) throw new DesignError('sign_in_cancelled', 'Sign-in was cancelled.');
    if (!await openBrowser(authorize.href)) return;
    process.stderr.write('Confirm sign-in in your browser.\n');
    const result = await callback.result;
    if (result?.kind === 'success') return true;
    if (signal.aborted) throw new DesignError('sign_in_cancelled', 'Sign-in was cancelled.');
    if (!result) throw new DesignError('unauthorized', 'The browser sign-in expired. Try again with --device if the browser is on another machine.');
    if (result.kind === 'error') throw result.error;
    throw new DesignError('forbidden', 'Browser sign-in was denied.');
  } finally { await callback.close(); }
}

async function saveLogin(issuer: string, tokens: Awaited<ReturnType<typeof exchange>>): Promise<void> {
  await withCredentials(issuer, store => store.save(saveAccess(issuer, 'mcp', tokens)));
}

const identityReply = z.strictObject({ ok: z.literal(true), data: personalIdentitySchema });

export async function externalIdentity(issuer: string, token?: string) {
  const authorization = token ?? await externalAccess(issuer, 'api');
  const response = await externalFetch(issuer, oauthPaths.identity, { headers: { Authorization: 'Bearer ' + authorization } });
  if (response.status === 401) throw missingCredential();
  if (response.status === 403) throw new DesignError('forbidden', 'The personal token does not include account read access.');
  const identity = identityReply.safeParse(await response.json().catch(() => undefined));
  if (!response.ok || !identity.success) throw new DesignError('service_unavailable', 'The selected server did not return a personal identity.');
  return identity.data.data;
}

export function readPatEnv(variable: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(variable)) throw new DesignError('invalid_input', 'Provide the name of an environment variable.');
  return requirePat(process.env[variable]);
}

function requirePat(value: string | undefined): string {
  const token = patSecretSchema.safeParse(value?.trim());
  if (!token.success) throw new DesignError('invalid_input', 'Provide a valid Helpra Design personal access token.');
  return token.data;
}

async function readStdinPat(signal: AbortSignal): Promise<string> {
  if (process.stdin.isTTY) {
    const prompt = terminalPrompts(signal);
    try { return requirePat(await prompt.ask('Personal access token: ', true)); } finally { prompt.close(); }
  }
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    text += String(chunk);
    if (text.length > 256) throw new DesignError('invalid_input', 'Personal access token input is too long.');
  }
  return requirePat(text);
}

export async function loginExternal(issuer: string, options: { device: boolean; deviceName?: string; patStdin: boolean; patEnv?: string }) {
  const controller = new AbortController();
  const abort = () => { controller.abort(); if (!process.stdin.isTTY && options.patStdin) process.stdin.destroy(); };
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    if (options.patStdin || options.patEnv) {
      const token = options.patEnv ? readPatEnv(options.patEnv) : await readStdinPat(controller.signal);
      const identity = await externalIdentity(issuer, token);
      await withCredentials(issuer, store => store.save({ kind: 'pat', issuer, token }));
      return { origin: issuer, user: identity };
    }
    const label = deviceLabelSchema.safeParse(options.deviceName ?? hostname().slice(0, 80));
    if (!label.success && options.deviceName !== undefined) throw new DesignError('invalid_input', 'Provide a valid device name.');
    const parameters = grantParameters(issuer, label.data ?? 'helpra-design CLI');
    if (options.device || !hasLocalBrowser() || !await browserLogin(issuer, parameters, controller.signal)) {
      await saveLogin(issuer, await deviceLogin(issuer, parameters, controller.signal));
    }
    return { origin: issuer };
  } catch (error) {
    if (controller.signal.aborted) throw new DesignError('sign_in_cancelled', 'Sign-in was cancelled.');
    if (error instanceof NativeOAuthError) throw new DesignError('forbidden', 'The server rejected the sign-in request.');
    throw error;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
