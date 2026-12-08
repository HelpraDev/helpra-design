import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isIP, SocketAddress } from 'node:net';
import { DesignError } from '../../contracts/design-error.js';
import { externalCsrfSchema } from '../../contracts/external-auth.js';
import type { ExternalTransportConfiguration } from '../../contracts/external.js';
import { isLoopbackAddress } from '../security.js';
import { sessionLifetimeMs } from './auth-store.js';
import { anonymousLifetimeMs } from './csrf.js';
import { header } from './request.js';

const sessionCookie = '__Host-hd_ext_session';
const anonymousCookie = '__Host-hd_ext_login';

export function secretDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function requestCookies(request: IncomingMessage): { session?: string; anonymous?: string } {
  const cookie = header(request, 'cookie');
  const result: { session?: string; anonymous?: string } = {};
  const seen = new Set<string>();
  for (const pair of cookie?.split(';') ?? []) {
    const entry = pair.trim();
    const separator = entry.indexOf('=');
    if (separator < 0) continue;
    const name = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (name !== sessionCookie && name !== anonymousCookie) continue;
    if (seen.has(name)) throw new DesignError('forbidden', 'Duplicate browser session cookie.');
    seen.add(name);
    if (externalCsrfSchema.safeParse(value).success) result[name === sessionCookie ? 'session' : 'anonymous'] = value;
  }
  return result;
}

function cookie(name: string, value: string, seconds: number): string {
  return `${name}=${value}; Max-Age=${seconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function externalSessionCookie(value = ''): string {
  return cookie(sessionCookie, value, value ? sessionLifetimeMs / 1000 : 0);
}

export function externalAnonymousCookie(value = '', remainingMs = anonymousLifetimeMs): string {
  return cookie(anonymousCookie, value, value ? Math.ceil(remainingMs / 1000) : 0);
}

export function clientNetworkKey(request: IncomingMessage, config: ExternalTransportConfiguration): string | undefined {
  let address = request.socket.remoteAddress;
  const proxied = config.mode === 'proxy';
  if (proxied) {
    if (!config.trustProxyClientIp || !isLoopbackAddress(address)) return;
    // The local proxy must overwrite this header with one client address.
    const forwarded = request.headersDistinct['x-real-ip'];
    if (forwarded?.length !== 1) return;
    address = forwarded[0];
  }
  if (!address || address.includes('%')) return;
  const family = isIP(address);
  if (!family) return;
  const canonical = family === 6 ? new SocketAddress({ address, family: 'ipv6' }).address : address;
  const client = canonical.replace(/^::ffff:(?=\d+\.)/i, '');
  if (proxied && (isLoopbackAddress(client) || client === '0.0.0.0' || client === '::')) return;
  if (isIP(client) === 4) return secretDigest(client);

  // Group IPv6 privacy addresses by prefix while retaining full IPv4 addresses.
  const [prefix, tail] = client.split('::');
  const left = prefix ? prefix.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return secretDigest(groups.slice(0, 4).join(':') + '/64');
}
