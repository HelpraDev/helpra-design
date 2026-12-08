import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { BlockList, connect, isIP, type Socket } from 'node:net';
import type { LookupFunction } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { isPublicGitIpv4 } from '../../../project/public-git.js';
import type { GitProvider } from '../../../contracts/external-integrations.js';

type NetworkKind = 'git' | 'smtp';
type Target = { kind: NetworkKind; hostname: string; port: number };
export interface IntegrationNetwork {
  open(target: Target, signal: AbortSignal): Promise<Socket>;
  tls?: Pick<ConnectionOptions, 'ca'>;
  timeoutMs?: number;
}

export const destinationBlocked = () => new DesignError('integration_destination_blocked', 'This destination is not approved by the instance operator.');
export const networkUnavailable = () => new DesignError('integration_network_unavailable', 'Could not connect to the integration.');
const gitCloud = { github: 'github.com', gitlab: 'gitlab.com' } as const;

export function gitApiTarget(provider: GitProvider, baseOrigin: string) {
  const base = new URL(baseOrigin);
  if (base.hostname === gitCloud[provider] && !base.port) return provider === 'github'
    ? { origin: 'https://api.github.com', prefix: '' } : { origin: base.origin, prefix: '/api/v4' };
  if (['github.com', 'api.github.com', 'gitlab.com'].includes(base.hostname)) throw destinationBlocked();
  return { origin: base.origin, prefix: provider === 'github' ? '/api/v3' : '/api/v4' };
}

function networks(ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [ip, size] = range.split('/');
    const family = isIP(ip ?? '');
    if (!ip || !family || size === undefined || !/^\d{1,3}$/u.test(size) ||
        Number(size) > (family === 6 ? 128 : 32) || range !== ip + '/' + size) throw destinationBlocked();
    list.addSubnet(ip, Number(size), family === 6 ? 'ipv6' : 'ipv4');
  }
  return list;
}

const deniedIpv4 = networks(['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '192.0.0.0/24', '224.0.0.0/3']);
const deniedIpv6 = networks([
  '::/128', '::1/128', '::ffff:0:0/96', 'fe80::/10', 'ff00::/8', '64:ff9b::/96', '64:ff9b:1::/48',
  '2001::/32', '2002::/16', 'fd00:ec2::254/128',
]);
const nonPublicIpv6 = networks(['2001:db8::/32', '3fff::/20']);
const globalIpv6 = networks(['2000::/3']);
const ipFamily = (family: number) => family === 6 ? 'ipv6' : 'ipv4';

function allowedAddress({ address, family }: LookupAddress, restricted?: BlockList): boolean {
  const type = ipFamily(family);
  if ((family === 6 ? deniedIpv6 : deniedIpv4).check(address, type)) return false;
  if (restricted) return restricted.check(address, type);
  return family === 4 ? isPublicGitIpv4(address) : globalIpv6.check(address, 'ipv6') && !nonPublicIpv6.check(address, 'ipv6');
}

const operatorRules = z.record(z.string().max(512), z.array(z.string().max(100)).max(128));
function rules(value?: string): Map<string, BlockList | undefined> {
  if (!value) return new Map();
  try {
    const entries = Object.entries(operatorRules.parse(JSON.parse(value) as unknown));
    return new Map(entries.map(([identity, ranges]) => [identity, ranges.length ? networks(ranges) : undefined]));
  } catch { throw new DesignError('invalid_input', 'The external integration network policy is invalid.'); }
}

export async function withinNetworkDeadline<T>(signal: AbortSignal, operation: () => Promise<T>, close?: () => void): Promise<T> {
  if (signal.aborted) throw networkUnavailable();
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => { close?.(); reject(networkUnavailable()); };
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([operation(), cancelled]); }
  finally { if (abort) signal.removeEventListener('abort', abort); }
}

function connected<T extends Socket>(socket: T, event: 'connect' | 'secureConnect', signal: AbortSignal, verify: () => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const close = () => { socket.destroy(); fail(networkUnavailable()); };
    const fail = (error: Error) => {
      signal.removeEventListener('abort', close);
      reject(error);
    };
    socket.once('error', fail);
    socket.once(event, () => {
      signal.removeEventListener('abort', close);
      if (!verify()) { socket.destroy(); fail(destinationBlocked()); return; }
      resolve(socket);
    });
    signal.addEventListener('abort', close, { once: true });
    if (signal.aborted) close();
  });
}

export function operatorNetwork(env: NodeJS.ProcessEnv = process.env,
  resolve: (host: string) => Promise<LookupAddress[]> = host => lookup(host, { all: true })): IntegrationNetwork {
  const git = rules(env.HELPRA_DESIGN_EXTERNAL_GIT_ORIGINS);
  const smtp = rules(env.HELPRA_DESIGN_EXTERNAL_SMTP_ENDPOINTS);
  return {
    async open({ kind, hostname, port }, signal) {
      if (isIP(hostname) || !hostname.includes('.') || /(?:^|\.)localhost$/u.test(hostname)) throw destinationBlocked();
      const id = kind === 'git' ? `https://${hostname}${port === 443 ? '' : ':' + port}` : `${hostname}:${port}`;
      const configured = kind === 'git' ? git : smtp;
      const cloud = kind === 'git' && ['https://api.github.com', 'https://github.com', 'https://gitlab.com'].includes(id);
      if (!cloud && !configured.has(id)) throw destinationBlocked();
      const addresses = await withinNetworkDeadline(signal, () => resolve(hostname)).catch(() => { throw networkUnavailable(); });
      if (!addresses.length || addresses.some(address => !allowedAddress(address, cloud ? undefined : configured.get(id)))) throw destinationBlocked();
      const peers = new BlockList();
      for (const { address, family } of addresses) peers.addAddress(address, ipFamily(family));
      const pinned: LookupFunction = (_, options, done) => {
        if (options.all) { done(null, addresses); return; }
        const selected = addresses.find(item => !options.family || item.family === options.family);
        if (selected) done(null, selected.address, selected.family);
        else done(networkUnavailable(), '', 0);
      };
      const socket = connect({ host: hostname, port, lookup: pinned, autoSelectFamily: true });
      try {
        return await connected(socket, 'connect', signal, () => Boolean(socket.remoteAddress &&
          peers.check(socket.remoteAddress, socket.remoteFamily === 'IPv6' ? 'ipv6' : 'ipv4')));
      } catch (error) {
        if (error instanceof DesignError) throw error;
        throw networkUnavailable();
      }
    },
  };
}

export function integrationTls(network: IntegrationNetwork, hostname: string): ConnectionOptions {
  return { ...network.tls, servername: hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2' };
}

export async function secureIntegrationSocket(network: IntegrationNetwork, target: Target, signal: AbortSignal): Promise<TLSSocket> {
  const socket = await network.open(target, signal);
  try {
    const secure = tlsConnect({ ...integrationTls(network, target.hostname), socket });
    return await connected(secure, 'secureConnect', signal, () => secure.authorized);
  } catch {
    socket.destroy();
    throw networkUnavailable();
  }
}
