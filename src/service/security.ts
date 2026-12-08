import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DesignError } from '../contracts/common.js';
import type { ServiceMode } from '../contracts/service.types.js';
import type { OperationActor } from '../contracts/operations.js';

export interface AuthenticateOptions {
  loopbackAutoAuth?: boolean;
  origin?: string;
}

function isRootDocumentNavigation(request: IncomingMessage, allowFrame: boolean): boolean {
  const target = request.url;
  return request.method === 'GET'
    && (target === '/' || target?.startsWith('/?') === true)
    && request.headers['sec-fetch-mode'] === 'navigate'
    && (request.headers['sec-fetch-dest'] === 'document' || allowFrame && request.headers['sec-fetch-dest'] === 'iframe')
    && request.headers.upgrade === undefined
    && !request.headers.connection?.split(',').some((value) => value.trim().toLowerCase() === 'upgrade');
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]';
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    return isLoopbackHostname(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (address === '::1' || address === '127.0.0.1' || address === '::ffff:127.0.0.1') return true;
  const ipv4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(ipv4);
}

function parseHostHeader(host: string | undefined, protocol: string): URL | undefined {
  if (!host || /[/?#@\\\s]/.test(host)) return undefined;
  try {
    const parsed = new URL(`${protocol}//${host}`);
    return parsed.host === host ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isMatchingLoopbackAlias(request: IncomingMessage, expected: URL): boolean {
  if (!isLoopbackHostname(expected.hostname) || !isLoopbackAddress(request.socket?.remoteAddress)) return false;
  const actual = parseHostHeader(request.headers.host, expected.protocol);
  if (!actual) return false;
  return isLoopbackHostname(actual.hostname) && actual.port === expected.port;
}

export function assertHost(request: IncomingMessage, origin: string): void {
  const expected = new URL(origin);
  if (request.headers.host === expected.host) return;
  if (isMatchingLoopbackAlias(request, expected)) return;
  throw new DesignError('forbidden', 'Unexpected Host header.');
}

export function assertOrigin(request: IncomingMessage, origin: string, { allowRootDocumentNavigation = false, allowRootFrameNavigation = false } = {}): void {
  assertHost(request, origin);
  const expected = new URL(origin);
  const allowedOrigin = request.headers.host === expected.host
    ? expected.origin
    : `${expected.protocol}//${request.headers.host}`;
  if (request.headers.origin !== undefined && request.headers.origin !== allowedOrigin) throw new DesignError('forbidden', 'Unexpected request origin.');
  if (request.headers['sec-fetch-site'] === 'cross-site' && !(allowRootDocumentNavigation && isRootDocumentNavigation(request, allowRootFrameNavigation))) throw new DesignError('forbidden', 'Cross-site control requests are not allowed.');
}

export function equal(actual: string, expected: string): boolean {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function trustsLoopback(request: IncomingMessage, mode: ServiceMode, options: AuthenticateOptions): boolean {
  return mode === 'local'
    && options.loopbackAutoAuth === true
    && request.headers['x-forwarded-for'] === undefined
    && request.headers.forwarded === undefined
    && options.origin !== undefined
    && isLoopbackOrigin(options.origin)
    && isLoopbackAddress(request.socket?.remoteAddress);
}

export function authenticate(
  request: IncomingMessage,
  humanToken: string,
  agentToken: string,
  mode: ServiceMode = 'local',
  publisherToken?: string,
  options: AuthenticateOptions = {},
): OperationActor {
  if (mode === 'external') throw new DesignError('unauthorized', 'External authentication is unavailable.');
  const authorization = request.headers.authorization;
  if (request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization').length > 1) throw new DesignError('unauthorized', 'Duplicate authorization is not allowed.');
  if (authorization === undefined) {
    if (trustsLoopback(request, mode, options)) {
      return { kind: 'human', trustedLocal: true };
    }
    throw new DesignError('unauthorized', 'A local bearer token is required.');
  }
  if (!authorization.startsWith('Bearer ')) throw new DesignError('unauthorized', 'A local bearer token is required.');
  const token = authorization.slice(7);
  if (publisherToken && mode === 'server' && equal(token, publisherToken)) return { kind: 'agent', trustedLocal: false, canPublish: true };
  if (equal(token, humanToken)) return { kind: 'human', trustedLocal: mode === 'local' };
  if (equal(token, agentToken)) return { kind: 'agent', trustedLocal: mode === 'local' };
  throw new DesignError('unauthorized', 'The local bearer token is invalid.');
}

export function validateToken(token: string): void {
  if (token.length < 16 || /\s/.test(token) || Array.from(token).some(character => character.charCodeAt(0) < 0x20)) throw new DesignError('invalid_input', 'Control tokens must contain at least 16 characters without whitespace.');
}
