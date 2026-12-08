import { request, type IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { z } from 'zod';
import { DesignError } from '../../../contracts/design-error.js';
import { gitPageNumber, gitPageSize, type GitProvider, type GitVerification } from '../../../contracts/external-integrations.js';
import { gitApiTarget, networkUnavailable, secureIntegrationSocket, type IntegrationNetwork } from './network.js';

const maxResponse = 2 * 1024 * 1024;
const maxMetadataBytes = 64 * 1024 * 1024;
const defaultTimeout = 8_000;
export const gitTreeResponseTooLarge = 'git_tree_response_too_large';
export const gitCredentialRejected = () => new DesignError('git_credentials', 'Git rejected the credential.');
export const gitPermissionDenied = () => new DesignError('git_permission', 'Git denied access with this credential.');
export const gitRateLimited = () => new DesignError('git_rate_limited', 'Git temporarily limited requests.');
export const gitTargetMissing = () => new DesignError('git_target_not_found', 'The repository or branch is unavailable.');

export function gitVerificationFailure(error: unknown): Exclude<GitVerification, 'verified'> | undefined {
  if (!(error instanceof DesignError)) return;
  switch (error.code) {
    case 'git_credentials': return 'credentials';
    case 'git_permission': return 'permission';
    case 'git_rate_limited': return 'rate_limited';
    case 'integration_network_unavailable': return 'network';
    case 'integration_destination_blocked': return 'destination';
  }
}

function requireSuccess(response: IncomingMessage, expectsTarget: boolean): void {
  const { statusCode: status, headers } = response;
  if (status === 200) return;
  if (status === 401) throw gitCredentialRejected();
  if (status === 429 || status === 403 && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'])) throw gitRateLimited();
  if (status === 403) throw gitPermissionDenied();
  if (status === 404) throw expectsTarget ? gitTargetMissing() : gitPermissionDenied();
  throw networkUnavailable();
}

async function requestBody(socket: TLSSocket, host: string, path: string, headers: Record<string, string>, signal: AbortSignal) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request({ path, headers: { ...headers, Host: host }, signal, createConnection: () => socket }, resolve).on('error', reject).end();
  });
  return response;
}

async function readBytes(response: IncomingMessage, limit: number, overflow: () => DesignError): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw overflow();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function exposesCredential(value: unknown, secret: string): boolean {
  if (typeof value === 'string') return value === secret || secret.length >= 12 && value.includes(secret);
  return value !== null && typeof value === 'object' &&
    Object.values(value).some(field => exposesCredential(field, secret));
}

export const pagination = (page: number) => `page=${page}&per_page=${gitPageSize}`;

export function nextPage(headers: IncomingMessage['headers'], page: number, size: number, provider: GitProvider): number | null {
  const nextLink = /<([^>]+)>;\s*rel="next"/u.exec(String(headers.link ?? ''))?.[1];
  const raw = headers['x-next-page'] ?? (nextLink && URL.parse(nextLink)?.searchParams.get('page'));
  if (typeof raw === 'string') return Number(raw) === page + 1 && gitPageNumber.safeParse(Number(raw)).success ? page + 1 : null;
  return provider === 'gitlab' && size === gitPageSize && gitPageNumber.safeParse(page + 1).success ? page + 1 : null;
}

export function providerHttp(network: IntegrationNetwork, profile: { provider: GitProvider; baseOrigin: string; secret: string }, deadline?: AbortSignal) {
  const { origin, prefix } = gitApiTarget(profile.provider, profile.baseOrigin);
  const { hostname, host, port } = new URL(origin);
  const headers = { 'User-Agent': 'Helpra Design',
    ...(profile.provider === 'github'
      ? { Authorization: `Bearer ${profile.secret}` }
      : { 'PRIVATE-TOKEN': profile.secret }),
  };
  async function withResponse<T>(path: string, accept: string, expectsTarget: boolean, read: (response: IncomingMessage) => Promise<T>) {
    const timeout = AbortSignal.timeout(network.timeoutMs ?? defaultTimeout);
    const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
    const socket = await secureIntegrationSocket(network, { kind: 'git', hostname, port: Number(port || 443) }, signal);
    try {
      const response = await requestBody(socket, host, prefix + path, { ...headers, Accept: accept }, signal);
      requireSuccess(response, expectsTarget);
      return await read(response);
    } catch (error) {
      if (error instanceof DesignError) throw error;
      throw networkUnavailable();
    } finally { socket.destroy(); }
  }
  const json = <T>(path: string, schema: z.ZodType<T>, expectsTarget = false, allowTruncation = false) =>
    withResponse(path, 'application/json', expectsTarget, async response => {
      const bytes = await readBytes(response, maxResponse, () => allowTruncation
        ? new DesignError(gitTreeResponseTooLarge, 'The Git tree listing exceeds the response limit.')
        : networkUnavailable());
      const data = schema.safeParse(JSON.parse(bytes.toString('utf8')) as unknown);
      if (!data.success || exposesCredential(data.data, profile.secret)) throw networkUnavailable();
      return { data: data.data, headers: response.headers };
    });
  const metadata = (path: string) => withResponse(path,
    profile.provider === 'github' ? 'application/vnd.github.raw+json' : 'application/octet-stream',
    true, response => readBytes(response, maxMetadataBytes, networkUnavailable));
  return Object.assign(json, { metadata });
}
export type ProviderHttp = ReturnType<typeof providerHttp>;
